// Inventory reconciliation over Aurora Retail's stock.

export async function fetchInventory(retailApiUrl) {
  const get = async (path) => {
    const res = await fetch(`${retailApiUrl}${path}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`retail API ${path} -> HTTP ${res.status}`);
    return res.json();
  };
  const products = await get("/products");
  return Promise.all(products.map((p) => get(`/inventory/${encodeURIComponent(p.sku)}`)));
}

export function reconcile(inventory, { lowStockThreshold, targetStock }) {
  const outOfStock = [];
  const lowStock = [];
  const recommendations = [];

  for (const item of inventory) {
    const available = Object.fromEntries(item.locations.map((l) => [l.locationId, l.units]));
    const short = item.locations
      .filter((l) => l.units <= lowStockThreshold)
      .sort((a, b) => a.units - b.units);

    for (const loc of short) {
      const entry = { sku: item.sku, product: item.name, locationId: loc.locationId, location: loc.name, units: loc.units };
      (loc.units === 0 ? outOfStock : lowStock).push(entry);

      let need = targetStock - loc.units;
      const donors = item.locations
        .filter((d) => d.locationId !== loc.locationId && d.locationId.startsWith("WH-"))
        .map((d) => ({ ...d, surplus: available[d.locationId] - targetStock }))
        .filter((d) => d.surplus > 0)
        .sort((a, b) => b.surplus - a.surplus);

      for (const donor of donors) {
        if (need <= 0) break;
        const qty = Math.min(need, donor.surplus);
        available[donor.locationId] -= qty;
        need -= qty;
        recommendations.push({
          sku: item.sku,
          product: item.name,
          units: qty,
          from: { locationId: donor.locationId, name: donor.name },
          to: { locationId: loc.locationId, name: loc.name },
        });
      }
      if (need > 0) entry.unresolvedUnits = need;
    }
  }

  const unresolved = [...outOfStock, ...lowStock].filter((e) => e.unresolvedUnits);
  const actions = [
    `Checked ${inventory.length} SKUs across ${new Set(inventory.flatMap((i) => i.locations.map((l) => l.locationId))).size} locations`,
    `Found ${outOfStock.length} out-of-stock and ${lowStock.length} low-stock locations (threshold: ${lowStockThreshold} units)`,
    `Prepared ${recommendations.length} warehouse transfer recommendation(s) for the operations team`,
    ...(unresolved.length ? [`${unresolved.length} location(s) can't be covered by transfers: purchase order needed`] : []),
  ];

  return { actions, outOfStock, lowStock, recommendations, unresolved };
}
