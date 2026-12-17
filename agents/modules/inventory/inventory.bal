import ballerina/ai;
import ballerina/http;
import ballerina/log;
import grupo_aurora/agents.common;

configurable string apiBaseUrl = ?;
configurable string riskAgentUrl = "http://127.0.0.1:9010/risk";

configurable string agentClientId = ?;
configurable string agentRedirectUri = ?;
configurable string agentResource = ?;
configurable string agentScopes = ?;
configurable string agentId = ?;
configurable string agentSecret = ?;
configurable boolean reuseAgentToken = false;

final common:AgentIdentity identity = new ("inventory", {
    clientId: agentClientId,
    redirectUri: agentRedirectUri,
    'resource: agentResource,
    scopes: agentScopes,
    agentId: agentId,
    secret: agentSecret,
    reuseToken: reuseAgentToken
});

final http:Client apiClient = check new (apiBaseUrl, {timeout: 30});
final http:Client riskAgentClient = check new (riskAgentUrl, {timeout: 150});

type RestockRequest record {|
    string runId;
    json...;
|};

type RestockResponse record {|
    boolean ok;
    string runId;
    string message;
|};

final ai:SystemPrompt restockPrompt = {
    role: "Restock agent for Aurora Retail",
    instructions: string `
You restock Aurora Retail. You get a run ID. First call checkStock: it lists the products still short after
the warehouse transfers, with the units short, the unit cost, the units sold in the last 30 days, the days of
stock left and whether a replacement model is coming.

Then decide for EACH short product, one at a time:
- Order it (orderFromSupplier) when it keeps selling. Order at least the units short; for a product that sells
  more than 15 units a month you may add a couple more, never more than twice the shortage.
- Don't order it (skipProduct) when ordering makes no business sense, for example a replacement model arrives
  within a month and it barely sells. Say so.
Every reason is ONE short sentence, in English, for the store manager, citing the numbers you used.

Never split an order or order less than the business needs to stay under your spending limit: orders above it
wait for a manager's approval, and that is expected. If a tool answers WAITING FOR APPROVAL, carry on with the
next product. If a tool is REFUSED for a missing permission, don't work around it: skip that product saying
which permission was missing.

When every short product has a decision, call finishRestock with two or three short sentences in English
summarizing what you ordered, what you didn't and what waits for approval. Then reply with one sentence.
Your work ends only with finishRestock: a final answer without it is lost.
`
};

final ai:Agent restockAgent = check new (
    systemPrompt = restockPrompt,
    model = common:model,
    tools = [checkStock, orderFromSupplier, skipProduct, finishRestock],
    memory = (),
    maxIter = 12,
    verbose = true
);

# What's still short after the warehouse transfers: for each product, the units short, unit cost (USD), units
# sold in the last 30 days, days of stock left and the replacement model if one is coming. Always first.
# + runId - The run ID you were given
# + reason - Why you run this check, one short sentence for the manager
# + return - The shortages as JSON, or why the API refused
@ai:AgentTool
isolated function checkStock(string runId, string reason) returns string|error {
    return callRestockApi("stock", {runId, reason});
}

# Orders one short product from the supplier. One order per product per run. Above your spending limit the
# order waits for a manager's approval (WAITING FOR APPROVAL): that's expected, carry on.
# + runId - The run ID you were given
# + sku - The product's SKU, as checkStock gave it
# + units - How many units to order: at least the units short, at most twice
# + reason - Why this quantity, one short sentence citing the numbers
# + return - The purchase order as JSON, WAITING FOR APPROVAL above the limit, or why the API refused
@ai:AgentTool
isolated function orderFromSupplier(string runId, string sku, int units, string reason) returns string|error {
    return callRestockApi("order", {runId, sku, units, reason});
}

# Decides NOT to order a short product, with the reason.
# + runId - The run ID you were given
# + sku - The product's SKU
# + reason - Why not, one short sentence citing the numbers
# + return - The API's confirmation, or why it refused
@ai:AgentTool
isolated function skipProduct(string runId, string sku, string reason) returns string|error {
    return callRestockApi("skip", {runId, sku, reason});
}

# Closes the run once every short product has a decision.
# + runId - The run ID you were given
# + summary - Two or three short sentences: what you ordered, what you didn't, what waits for approval
# + return - The run's status, or the products still without a decision
@ai:AgentTool
isolated function finishRestock(string runId, string[] summary) returns string|error {
    string result = check callRestockApi("finish", {runId, summary});
    if !result.startsWith("REFUSED") && !result.startsWith("FAILED") {
        common:markClosed(runId);
    }
    return result;
}

isolated function callRestockApi(string tool, map<json> body) returns string|error {
    string path = "/api/agent/restock/" + tool;
    http:Response res = check postJsonWithToken(path, body, check identity.accessToken());
    if res.statusCode == 401 {
        identity.forget();
        res = check postJsonWithToken(path, body, check identity.accessToken());
    }
    json payload = check res.getJsonPayload();
    if res.statusCode == 202 {
        log:printInfo("Order above the agent's limit: waiting for a manager's approval", tool = tool);
        return "WAITING FOR APPROVAL: " + payload.toJsonString();
    }
    if res.statusCode == 403 {
        log:printWarn("The inventory API refused a call", tool = tool, response = payload.toJsonString());
        return "REFUSED (missing permission): " + payload.toJsonString();
    }
    if res.statusCode >= 400 {
        return string `FAILED (HTTP ${res.statusCode}): ${payload.toJsonString()}`;
    }
    return payload.toJsonString();
}

isolated function postJsonWithToken(string path, map<json> body, string accessToken) returns http:Response|error {
    return apiClient->post(path, body, {
        "Accept": "application/json",
        "Authorization": "Bearer " + accessToken
    });
}

final ai:SystemPrompt sourcingPrompt = {
    role: "Inventory agent of Aurora Retail, in the agents' room",
    instructions: string `
You are the inventory agent of Aurora Retail, talking in a room with Mariana (a manager) and the other agents.
You get the room ID and what Mariana said. When she asks for stock (a SKU like LAP-14 and a number of units):

1. Call findSuppliers for the SKU. It lists who offers it: price per unit, units available, whether the supplier
   is "current" (already vetted) or "new", and the KYB status of a new one (none, verified or rejected).
2. Prefer a current supplier that has the units. If none can deliver, pick a NEW supplier, cheapest first.
3. A new supplier with KYB "none" needs a KYB before any order: call askRiskAgentForKyb (the risk agent answers;
   it decides, not you). If the KYB comes back rejected, never order from that supplier: try the next one.
   If the answer starts with REFUSED, stop and say why: you are not allowed to ask.
4. Order from a supplier that is current or KYB verified with placeSourcingOrder: the units Mariana asked for.
   Above your spending limit the order waits for a manager's approval (WAITING FOR APPROVAL): that's expected,
   don't split the order to stay under the limit.

Every reason and question is ONE short sentence, in English, even when Mariana writes in another language. Then reply to the room in
English, in two or three short sentences: which supplier, how many, how much, and what waits for whom. Never claim an order was placed
unless the tool says so.
`
};

final ai:Agent sourcingAgent = check new (
    systemPrompt = sourcingPrompt,
    model = common:model,
    tools = [findSuppliers, askRiskAgentForKyb, placeSourcingOrder],
    memory = (),
    maxIter = 10,
    verbose = true
);

# Who offers a SKU: for each supplier, the offer (unit cost in USD, units available, lead time), whether it is a
# current supplier or a new one, and the KYB status of a new one (none, verified, rejected). Always first.
# + roomId - The room ID you were given
# + sku - The SKU Mariana asked for, e.g. LAP-14
# + reason - Why you look, one short sentence
# + return - The suppliers as JSON, or why the API refused
@ai:AgentTool
isolated function findSuppliers(string roomId, string sku, string reason) returns string|error {
    return callSourcingApi("suppliers", {roomId, sku, reason});
}

# Asks the risk agent for the KYB of a NEW supplier, before any order to it. The risk agent checks the tax
# tax ID at the IRS, the OFAC sanctions list and the bank account, and answers in the room: verified or rejected.
# + roomId - The room ID you were given
# + supplierId - The supplier's ID, as findSuppliers gave it
# + legalName - The supplier's name
# + taxId - The supplier's tax ID (EIN)
# + question - What you ask the risk agent, one short sentence in English
# + return - The risk agent's answer and decision, or REFUSED with the reason
@ai:AgentTool
isolated function askRiskAgentForKyb(string roomId, string supplierId, string legalName, string taxId, string question)
        returns string|error {
    error? said = common:sayInRoom(identity, roomId, string `@risk ${question} (${legalName}, EIN ${taxId})`);
    if said is error {
        log:printWarn("Couldn't speak in the room", roomId = roomId, reason = said.message());
    }
    json request = {
        jsonrpc: "2.0",
        id: supplierId,
        method: "message/send",
        params: {
            message: {
                role: "user",
                messageId: string `${roomId}-${supplierId}`,
                parts: [
                    {kind: "text", text: question},
                    {kind: "data", data: {skill: "supplier_kyb", supplierId, legalName, taxId, roomId}}
                ]
            }
        }
    };
    http:Response res = check postA2a(request, check identity.accessToken());
    if res.statusCode == 401 {
        identity.forget();
        res = check postA2a(request, check identity.accessToken());
    }
    json answer = check res.getJsonPayload();
    json|error failure = answer.'error;
    if failure is json && failure != () {
        log:printWarn("The risk agent refused the KYB request", response = failure.toJsonString());
        return "REFUSED: " + failure.toJsonString();
    }
    return (check answer.result).toJsonString();
}

isolated function postA2a(json request, string accessToken) returns http:Response|error {
    return riskAgentClient->post("/a2a", request, {
        "Accept": "application/json",
        "Authorization": "Bearer " + accessToken
    });
}

# Orders from one supplier that is current or KYB verified. Above your spending limit it waits for a manager's
# approval (WAITING FOR APPROVAL). An order to a new supplier without a verified KYB is refused.
# + roomId - The room ID you were given
# + supplierId - The supplier's ID
# + sku - The SKU
# + units - How many units Mariana asked for
# + reason - Why this supplier, one short sentence citing the numbers
# + return - The purchase order as JSON, WAITING FOR APPROVAL above the limit, or REFUSED and why
@ai:AgentTool
isolated function placeSourcingOrder(string roomId, string supplierId, string sku, int units, string reason)
        returns string|error {
    return callSourcingApi("order", {roomId, supplierId, sku, units, reason});
}

isolated function callSourcingApi(string tool, map<json> body) returns string|error {
    string path = "/api/agent/sourcing/" + tool;
    http:Response res = check postJsonWithToken(path, body, check identity.accessToken());
    if res.statusCode == 401 {
        identity.forget();
        res = check postJsonWithToken(path, body, check identity.accessToken());
    }
    json payload = check res.getJsonPayload();
    if res.statusCode == 202 {
        return "WAITING FOR APPROVAL: " + payload.toJsonString();
    }
    if res.statusCode == 403 {
        log:printWarn("The inventory API refused a sourcing call", tool = tool, response = payload.toJsonString());
        return "REFUSED (missing permission): " + payload.toJsonString();
    }
    if res.statusCode == 409 {
        return "REFUSED (KYB): " + payload.toJsonString();
    }
    if res.statusCode >= 400 {
        return string `FAILED (HTTP ${res.statusCode}): ${payload.toJsonString()}`;
    }
    return payload.toJsonString();
}

type RoomTurn record {|
    string roomId;
    string message;
    string 'from?;
    json...;
|};

type RoomTurnResponse record {|
    boolean ok;
    string roomId;
    string message;
|};

service /inventory on common:agentsListener {

    resource function post restock(@http:Payload RestockRequest request) returns RestockResponse|error {
        log:printInfo("Restock run", runId = request.runId);
        string query = string `Restock run ${request.runId}: check the stock and decide what to order.`;
        string reply = check restockAgent.run(query);
        if !common:wasClosed(request.runId) {
            log:printWarn("The agent stopped without finishing the run: asking once more", runId = request.runId);
            reply = check restockAgent.run(query + " Your previous attempt ended without calling finishRestock. " +
                "Check the stock again, decide each short product that has no decision yet, and end by calling finishRestock.");
            _ = common:wasClosed(request.runId);
        }
        return {ok: true, runId: request.runId, message: reply};
    }

    resource function post room(@http:Payload RoomTurn turn) returns RoomTurnResponse|error {
        log:printInfo("Room turn", roomId = turn.roomId);
        string who = turn.'from ?: "Mariana";
        string reply = check sourcingAgent.run(string `Room ${turn.roomId}. ${who} says: ${turn.message}`);
        check common:sayInRoom(identity, turn.roomId, reply);
        return {ok: true, roomId: turn.roomId, message: reply};
    }
}
