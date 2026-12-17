# Grupo Aurora: AI agents with their own identity

A staff console for Grupo Aurora, a fictional U.S. retailer and bank. Three people and two AI agents work in it, and
each one has its **own identity in Choreo IAM** (Identity Server 7.3). Every call to Aurora's APIs carries a token,
every API checks it, and the console's **decision ledger** shows who called, with which permission, and the verdict.

From a fresh Choreo IAM to a working demo takes minutes: one script creates every application, role, user and agent,
and writes the settings files. No clicking through the IS console to get started.

```bash
git clone https://github.com/sateav/aurora.git
cd aurora
```

## Who's who

| Who | Sign in as | Password | Identity in Choreo IAM | What they show |
|---|---|---|---|---|
| **Carlos** | `carlos` | `Aurora-Demo-2026!` | User, role `customers` | Least privilege: one section open, the rest locked; the API refuses even when he calls it directly |
| **Mariana** | `mariana` | `Aurora-Demo-2026!` | User, all five console roles | Approvals with a second factor (TOTP); she asks the agents to work |
| **Luis** | `luis` | `Aurora-Demo-2026!` | User, Choreo IAM administrator | Changes roles and ends sessions in Choreo IAM; the console follows within seconds |
| IS administrator | `admin` | `admin` | IS's built-in administrator | Used once, by the setup script |
| **inventory-agent** | (app-native, ID and secret) | in `agents/Config.toml` | Agent identity (`aut=AGENT`) | Decides what to order; above its $5,000 limit an order waits for Mariana |
| **risk-agent** | (app-native, ID and secret) | in `agents/Config.toml` | Agent identity (`aut=AGENT`) | Chooses its credit checks; the credit bureau needs Mariana's consent |

The people's password is the setup's default; choose another with `DEMO_PASSWORD` when you run it.

| Where | URL |
|---|---|
| The Aurora console (Carlos, Mariana) | http://localhost:5173 |
| The Choreo IAM console (Luis, admin) | https://localhost:9443/console |

The console's labels come in English, Spanish and Portuguese; the agents always work and answer in English. All data
is made up.

## What you need

- **macOS or Linux** with `git`.
- **Node.js 24** (the current LTS).
- **Two Javas**: **Java 21** for Choreo IAM, and **Java 25** for Ballerina. Keep Java 25 as your default (`java -version`)
  and start IS with Java 21, as in step 1. On a Mac, `/usr/libexec/java_home -V` lists the ones you have.
- **Choreo IAM 7.3** (the Identity Server 7.3 ZIP from choreolabs.com), unzipped in a new folder.
- **Ballerina 2201.14.1** (`bal`), for the agents.
- An **OpenAI API key** for the agents' model, or an Anthropic one if you prefer Claude.
- An **authenticator app** on your phone (Google Authenticator, Microsoft Authenticator, 1Password…), for Mariana's
  second factor.
- Free ports: **9443** (Choreo IAM), **9001** (Aurora's APIs), **9010** (the agents) and **5173** (the console).

## Set up (once)

**1. Start Choreo IAM with Java 21**, in its own terminal, and leave it open: its log is part of the demo.

```bash
cd ~/wso2/wso2is-7.3.0 && JAVA_HOME=$(/usr/libexec/java_home -v 21) ./bin/wso2server.sh
```

Change `~/wso2/wso2is-7.3.0` to the folder where you unzipped IS; if the folder is wrong, the `&&` stops the line. Wait
for `WSO2 Carbon started`. On Linux, set `JAVA_HOME` to your Java 21 folder instead (for example
`/usr/lib/jvm/java-21-openjdk-amd64`). Only IS uses Java 21; everything else keeps your default, Java 25.

Open another terminal, in the `aurora` folder, for steps 2 to 5.

**2. Install:**

```bash
(cd services && npm install) && (cd web && npm install)
```

**3. Set up Choreo IAM with one command:**

```bash
node scripts/setup-is.mjs
```

It creates everything the demo needs, through IS's management APIs: the console's API resource with its ten
permissions, the console application (PKCE, roles in the token, TOTP for step-up), five roles, the three users, an
application that lets the console API read roles live, and both agents with their applications, API resources and
roles. Then it writes `.env`, `agents/Config.toml` and IS's certificate (`certs/is-cert.pem`). Running it again changes
nothing.

Options, as environment variables: `IS_URL` (default `https://localhost:9443`), `IS_HOME` (IS's folder, if the script
doesn't find it), `IS_ADMIN_USER` /
`IS_ADMIN_PASSWORD` (default `admin` / `admin`), `DEMO_PASSWORD` (the three users' password, default
`Aurora-Demo-2026!`). The script also finds IS's folder (from `IS_HOME`, or from the IS running on this machine) and
points the console at IS's own audit log, for the ledger's **Choreo IAM** tab: its last lines say where.

**4. Add your model's API key** to `agents/Config.toml`, in the `[grupo_aurora.agents.common]` section. OpenAI is the
default:

```toml
modelProvider = "openai"
apiKey = "sk-..."
modelName = "gpt-5.4"
```

To use Claude instead:

```toml
modelProvider = "anthropic"
apiKey = "sk-ant-..."
modelName = "claude-sonnet-5-5"   # default: claude-haiku-5-5
```

`.env`, `agents/Config.toml` and `certs/` hold secrets: they're in `.gitignore`, keep them there.

**5. Build the agents** (with Java 25, your default):

```bash
cd agents && bal build
```

## Run

Choreo IAM runs in its own terminal (step 1; the same command on later days). Then three more terminals, from the
`aurora` folder:

```bash
cd services && npm start        # Aurora's APIs on 9001
cd agents && bal run            # both agents on 9010
cd web && npm run dev           # the console on 5173
```

Open **http://localhost:5173**. To stop, press **Ctrl+C** in each terminal. Choreo IAM
stops the same way, in its terminal.

If a service exits at once, a port is taken. Check what holds it:

```bash
lsof -nP -iTCP:9001 -iTCP:9010 -iTCP:5173 -sTCP:LISTEN
```

An older copy of Aurora under pm2 is a common culprit: `pm2 stop all`. API Manager also uses 9443 by default, so
don't run it alongside Choreo IAM without a port offset.

To put the demo data back to its starting point, restart the services (the data lives in memory) or run
`cd services && npm run reset`.

## The demo, in acts (about 15 minutes)

Two windows side by side: the Aurora console (http://localhost:5173) and the Choreo IAM console
(https://localhost:9443/console), signed in as **luis**. Every act is the same move: change something in Choreo IAM,
or ask for something in Aurora, and watch what happens.

**Act 1: remove a role.** Sign in to Aurora as `carlos`. Home lists what his identity allows: only `get_customers`;
**Customers** works (look up C-1001). Now, as Luis, remove the `customers` role from Carlos (User Management → Roles →
customers → Users). Don't touch Aurora: within seconds the padlock closes on **Customers** and the ledger stamps *your
roles or permissions changed in Choreo IAM*. Click **Call the API anyway**: 403. His token still lists the role; the API
asked Choreo IAM. Give the role back, and give him `financing` too: **Financing** opens.

**Act 2: end a session.** As Luis, end Carlos's session (User Management → Users → carlos → Active sessions). The Aurora
console says so at once and asks him to sign in again.

**Act 3: a second factor for what matters.** **Switch user** to `mariana`, password only. On **Financing**, review
C-1001 for $1,000 and approve a plan: the API answers *step-up required*, and the console sends her back to Choreo IAM.
The first time, IS shows a QR code: scan it with the authenticator app, then enter the code. Back in Aurora, the
approval goes through, and **Access token** shows both factors under *Authentication methods*.

**Act 4: an agent with a spending limit.** On **Purchasing**, **Ask the agent to restock**. Every run gets its own
market: two to four products run short, each sells at its own pace, and sometimes a new model is on the way. The
inventory agent signs in to Choreo IAM as itself, checks the stock, and decides product by product, explaining why: it
orders what sells, and may skip what's about to be replaced. An order above its $5,000 limit waits; Mariana approves it
in the purchase orders table with her second factor. The ledger shows both identities: hers and the agent's. Aurora
Retail's own stock doesn't change; set `RESTOCK_SCENARIO=fixed` in `.env` to get the same story every time.

**Act 5: an agent that chooses its checks.** On **Credit**, the page draws 4 of the bank's 8 customers, each with a
random amount (**Other customers** draws again), so every demo tells a different story. The risk agent always reads the
history, then decides: verify the income when the amount is more than twice the monthly income or the income isn't
verified; query the credit bureau for a customer of less than a year or with late payments. The bureau pauses for
Mariana's consent with a second factor. Then the agent recommends approve, review or decline, with its reasons.

**Act 6: one agent asks another.** Open the **Agents' room** and send the sample: *"@inventory We're out of LAP-14 and
Central Distribution can't deliver for 6 weeks. Get 10 from another supplier."* The inventory agent finds two new
suppliers and asks the risk agent, with its own token, to check them (tax ID, OFAC sanctions list, bank account).
Pacific Rapid Imports is on the OFAC list: rejected. Midwest Tech Wholesale is verified, and the order (10 × $770)
waits for Mariana's approval. The margin shows what Choreo IAM saw at each step.
Two more samples tell other stories. **Tablets**: the cheapest new supplier has a revoked tax ID (rejected), the next
is verified with warnings (one year in business, a bank account in another name), and 25 × $258 waits for approval.
**TVs**: Pacific Rapid Imports offers them too; if the risk agent already rejected it, the inventory agent skips it
without asking again and goes to Hudson Valley Electronics.

**Act 7: remove a permission from an agent.** As Luis, remove `verify_income` from the role `risk-agent-role`, and
screen a customer with a large amount. The income check is refused and recorded, and the agent recommends a review
instead. The agent signs in for every task, so no restart is needed. Put the permission back.

## How it's built

```
aurora/
├── scripts/setup-is.mjs    # sets up Choreo IAM and writes .env, agents/Config.toml, certs/
├── services/               # Aurora's APIs: one Node + Express process on 127.0.0.1:9001
│   ├── src/
│   │   ├── console-api.js  #   /console        the console's backend (people's tokens)
│   │   ├── inventory-ops.js #  /inventory-ops  for the inventory agent (its own token)
│   │   ├── risk-ops.js     #   /risk-ops       for the risk agent (its own token)
│   │   ├── chat.js         #   /chat           the agents' room
│   │   ├── retail.js       #   /retail         Aurora Retail (internal, no auth)
│   │   ├── bank.js         #   /bank           Aurora Bank (internal, no auth)
│   │   └── include/        #   token checks, live roles, IS's audit log, storage, the permission names
│   └── data/*.json         #   the demo data
├── agents/                 # both agents: one Ballerina process on 127.0.0.1:9010, two identities
│   └── modules/            #   inventory/, risk/, and common/ (the IS login, the model, the listener)
└── web/                    # the console: React, Choreo Labs' React SDK, on localhost:5173
```

Only the console runs in the browser. Everything else listens on `127.0.0.1`. `/retail` and `/bank` stand for core
systems with no authentication of their own: never publish port 9001 as a whole.

### Permissions

The console's permissions, and the roles that hold them (audience: the "Aurora console" application):

| Role | Permissions |
|---|---|
| `customers` | `get_customers` |
| `financing` | `get_financing_options`, `approve_financing`, `get_credit_scores` |
| `agents` | `run_agents`, `get_purchase_orders`, `approve_purchase_orders` |
| `audit` | `get_audit_trail` (the ledger's **Choreo IAM** tab) |
| `risk` | `run_credit_screening`, `approve_bureau_check` |

`approve_financing`, `approve_purchase_orders` and `approve_bureau_check` also need a second factor in the current
sign-in.

The agents' permissions, each on its own API resource and role:

| Agent | Role | Permissions |
|---|---|---|
| inventory-agent | `inventory-agent` | `reconcile_inventory` (check the stock), `create_purchase_orders`, `request_supplier_kyb` (ask the risk agent) |
| risk-agent | `risk-agent-role` | `get_customer_history`, `verify_income`, `query_credit_bureau`, `verify_supplier` |

The names live in one file, `services/src/include/access-policy.js`, which the APIs and the console both read.

### What the APIs enforce, whatever the model decides

- **Restock**: the stock check comes first; at most twice the shortage; one decision per product (an order can't be
  split to stay under the limit); above `AGENT_PO_LIMIT` ($5,000) the order waits for a person with
  `approve_purchase_orders` and a second factor.
- **Credit screening**: one permission per check; the bureau needs a manager's consent for that screening, even though
  the agent holds `query_credit_bureau`; a verdict only after the history.
- **Agents' room**: the asking agent needs `request_supplier_kyb` (the risk API checks both agents' tokens); no order to
  a new supplier without a verified KYB; the same spending limit.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| A user signs in but every section is locked, "No console roles" | The console application didn't share the roles. Run `node scripts/setup-is.mjs` again: it sets the roles as required and skips IS's consent screen |
| `npm start` exits at once, or the console talks to an old setup | A port is taken: see **Run** above |
| The agents refuse to start, or say *Missing permissions* | `agents/Config.toml` doesn't match IS. Run the setup again; it fills in what's missing |
| `agents/Config.toml` was deleted | The setup creates two new agents (IS shows an agent's secret only once). Delete the old ones in the IS console, under **Agents** |
| The ledger's **Choreo IAM** tab says the audit log isn't connected | `IS_AUDIT_LOG` in `.env` is missing. With IS running on this machine, run `node scripts/setup-is.mjs` again (it finds IS's folder), then restart the services |
| An agent's call gets 401 or 403 | The response's `error_description` and `details` say which check failed (issuer, audience, expiry, `aut`, role or permission) and what the token had |

Not included: tracing the agents in Agent Manager. Its Ballerina package isn't on public Ballerina Central yet.

---

## Appendix A: how Aurora talks to Choreo IAM

Four conversations, one per arrow:

```
             ┌──────────────────────── Choreo IAM (IS 7.3, https://localhost:9443) ───────────────────────┐
             │  users, roles, permissions     agent identities (aut=AGENT)     second factor (TOTP)       │
             │  /oauth2/authorize  /oauth2/authn  /oauth2/token  /oauth2/jwks  /oauth2/userinfo          │
             │  /scim2/v2/Roles  /scim2/Users        repository/logs/audit.log                           │
             └───────▲───────────────▲────────────────────▲────────────────────▲──────────────────────────┘
          ① sign-in  │   ② agent     │      ③ keys,        │ live roles         ④ audit log
          (PKCE)     │   sign-in     │        userinfo     │ (M2M app)          (read the file)
 ┌─────────────┐     │               │                     │
 │ Console     │─────┘     token     ┌────────────────────────┐
 │ React :5173 │──────────────────▶  │ Aurora /console :9001  │
 └─────────────┘                     └───────────┬────────────┘
                                                 │ "start the agent" (no person's token passed on)
                                                 ▼
                  ┌──────────────────────────────┐   agent token   ┌──────────────────────────┐
                  │ Agents :9010   /inventory    │───────────────▶ │ Aurora /inventory-ops    │
                  │ (one process)  /risk         │───────────────▶ │ Aurora /risk-ops         │
                  └──────────────────────────────┘                 └──────────────────────────┘
```

**① A person signs in.** The console runs OIDC authorization code with PKCE against IS, asking for the console's
permissions. IS returns an access token (a JWT with the roles and the granted permissions) and an ID token (with `amr`,
how the person signed in). For an approval, the API looks for a second factor in the current sign-in; without one it
answers `403 step_up_required`, and the console sends the person back to IS with `acr_values=mfa&prompt=login`. The
login flow's script then adds the TOTP step. IS 7.3 records the factors only in the ID token, so the console sends it
along with approvals (`X-ID-Token`), and the API checks that IS signed it for the console, for the same person, recently.

**② An agent signs in as itself.** IS 7.3 agent identities: the agent isn't a borrowed user account or just a client
secret. It signs in with app-native authentication, three calls and no browser:

```
agent ──POST /oauth2/authorize (client_id, scopes, resource, PKCE, response_mode=direct)──▶ IS
      ◀── flowId ──────────────────────────────────────────────────────────────────────────
agent ──POST /oauth2/authn     (flowId, username = agent ID, password = agent secret)───────▶ IS
      ◀── authorization code ───────────────────────────────────────────────────────────────
agent ──POST /oauth2/token     (code, PKCE verifier, resource)───────────────────────────────▶ IS
      ◀── access token: aut=AGENT, its role, the permissions IS agreed to ─────────────────────
```

IS grants a permission only when it's asked for (in `agentScopes`), exists on the API resource, is authorized for the
agent's application, and belongs to the agent's role. The agent signs in for every task, so a change in IS applies on
its next call. It never uses the person's token: when Mariana starts a screening, the risk API sees the risk agent.

**③ The APIs check every token.** Each API verifies the signature with IS's keys (`/oauth2/jwks`, cached), then `iss`,
`aud`, `exp` and, per route, `aut=AGENT`, a role and the permissions. A failure is a 401 or a 403 naming what was
missing. The console API also asks IS what the person may do *now*, on every call (with a 3-second cache): their roles
through `/oauth2/userinfo`, with their own token, and what those roles grant through the SCIM2 Roles API, with its own
machine-to-machine application. So a role removed in IS is refused on the next call, although the browser's token still
lists it, and a session ended in IS fails at once.

**④ What IS itself recorded.** With `get_audit_trail`, the console API reads IS's `audit.log` and turns the lines that
matter into sentences: sign-ins and their factors, refused sign-ins, ended sessions, role and permission changes, and
agent sign-ins. IS masks user names in its log; the SCIM2 Users API puts them back.

### One round trip: a credit screening with the bureau

```mermaid
sequenceDiagram
    actor M as Mariana (browser)
    participant IS as Choreo IAM (IS 7.3)
    participant C as Console API /console
    participant A as Risk agent :9010/risk
    participant R as Risk API /risk-ops

    M->>IS: sign in (code + PKCE)
    IS-->>M: user token (role risk)
    M->>C: start a screening (user token)
    C->>IS: userinfo + Roles API: still allowed?
    C->>A: screen C-1003
    A->>IS: authorize → authn (agent ID, secret) → token
    IS-->>A: agent token (aut=AGENT, its permissions)
    A->>R: history (agent token)
    R-->>A: OK
    A->>R: credit bureau (agent token)
    R-->>A: 409 consent_required
    Note over A: the agent stops and says it's waiting
    M->>C: authorize the bureau check
    C-->>M: 403 step_up_required
    M->>IS: sign in again with acr_values=mfa (TOTP)
    IS-->>M: new tokens (amr includes TOTP)
    M->>C: authorize the bureau check (new tokens)
    C->>R: consent granted by Mariana
    C->>A: resume
    A->>R: credit bureau (agent token)
    R-->>A: OK → recommendation
```

A permission alone isn't always enough: the agent holds `query_credit_bureau`, and the API still requires a person with
the right role and a fresh second factor to consent for this customer.

## Appendix B: other second factors

The setup gives the console's login flow two steps: password, then TOTP, with this script, so a normal sign-in asks for
the password only and a step-up (`acr_values=mfa`) asks for both:

```js
var stepUpAcr = "mfa"; // must match STEP_UP_ACR and VITE_STEP_UP_ACR in .env
var onLoginRequest = function (context) {
    var selectedAcr = selectAcrFrom(context, [stepUpAcr]);
    context.selectedAcr = selectedAcr;
    executeStep(1);
    if (selectedAcr === stepUpAcr) {
        executeStep(2);
    }
};
```

To offer email or SMS codes too, add them to **step 2** (Applications → Aurora console → Login Flow), next to TOTP.
Options side by side in the same step are alternatives: put a code in step 1 and IS accepts the password alone.

- **Email OTP**: the super tenant takes its email server from `deployment.toml` only. Stop IS, add an
  `[output_adapter.email]` section (SMTP host, port 587, `enable_start_tls = true`, user and app password), start IS, and
  give each demo user a mailbox you can open on stage.
- **SMS OTP**: IS console → Notification Channels → SMS Provider (Twilio: account SID, auth token, sender number). Each
  user needs a mobile number in E.164 format; on a Twilio trial, the destination must be verified first.

TOTP needs no network from IS, which makes it the safe choice at a venue.
