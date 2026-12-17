// In-memory storage, reloaded from the seed data on start and on reset.

export async function openStore({ seed, unique = [] }) {
  return openMemory({ seed, unique });
}

const getPath = (obj, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

function setPath(obj, path, value) {
  const keys = path.split(".");
  const last = keys.pop();
  const target = keys.reduce((o, k) => (o[k] ??= {}), obj);
  target[last] = value;
}

function matches(doc, filter) {
  return Object.entries(filter).every(([path, cond]) => {
    const value = getPath(doc, path);
    if (cond && typeof cond === "object" && "$gte" in cond) return value >= cond.$gte;
    return value === cond;
  });
}

function applyUpdate(doc, update) {
  for (const [path, v] of Object.entries(update.$set ?? {})) setPath(doc, path, v);
  for (const [path, v] of Object.entries(update.$inc ?? {})) setPath(doc, path, (getPath(doc, path) ?? 0) + v);
  for (const [path, v] of Object.entries(update.$push ?? {})) setPath(doc, path, [...(getPath(doc, path) ?? []), v]);
}

function openMemory({ seed, unique }) {
  let data;
  let counters;
  const coll = (name) => (data[name] ??= []);
  const copy = (d) => (d ? structuredClone(d) : null);

  const store = {
    info: { mode: "memory" },
    find: async (name, filter = {}) => coll(name).filter((d) => matches(d, filter)).map(copy),
    findOne: async (name, filter) => copy(coll(name).find((d) => matches(d, filter))),
    insertOne: async (name, doc) => {
      for (const [c, field] of unique) {
        if (c === name && coll(name).some((d) => d[field] === doc[field])) {
          throw Object.assign(new Error(`Duplicate ${field}`), { code: 11000 });
        }
      }
      coll(name).push(structuredClone(doc));
    },
    updateOne: async (name, filter, update) => {
      const doc = coll(name).find((d) => matches(d, filter));
      if (doc) applyUpdate(doc, update);
      return Boolean(doc);
    },
    nextId: async (name, start) => {
      counters[name] = (counters[name] ?? 0) + 1;
      return start + counters[name];
    },
    reset: async () => {
      data = seed();
      counters = {};
    },
  };
  store.reset();
  return store;
}
