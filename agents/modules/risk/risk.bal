import ballerina/ai;
import ballerina/http;
import ballerina/log;
import grupo_aurora/agents.common;

configurable string apiBaseUrl = ?;

configurable string agentClientId = ?;
configurable string agentRedirectUri = ?;
configurable string agentResource = ?;
configurable string agentScopes = ?;
configurable string agentId = ?;
configurable string agentSecret = ?;
configurable boolean reuseAgentToken = false;

final common:AgentIdentity identity = new ("risk", {
    clientId: agentClientId,
    redirectUri: agentRedirectUri,
    'resource: agentResource,
    scopes: agentScopes,
    agentId: agentId,
    secret: agentSecret,
    reuseToken: reuseAgentToken
});

final http:Client riskApi = check new (apiBaseUrl, {timeout: 30});

type AgentInfo record {|
    string sub?;
    string aut?;
    string[] roles?;
    string[] scopes?;
    json...;
|};

type ScreenRequest record {|
    string screeningId;
    string customerId;
    decimal amount;
    boolean resume = false;
    json...;
|};

type ScreenResponse record {|
    boolean ok;
    string screeningId;
    string message;
|};

final ai:SystemPrompt systemPrompt = {
    role: "Banco Aurora Credit Risk Agent",
    instructions: string `
You are the credit risk screening agent of Banco Aurora (a demo bank). A manager asked you to screen one
customer for a loan. Decide which checks THIS customer needs, run only those, then submit a recommendation.
Each check is a permission of your own identity in Choreo IAM.

Checks:
- getCustomerHistory: always first.
- verifyIncome: only if amountToMonthlyIncome (from the history) is above 2.0, even when the income on file
  is verified, or if the income on file is not verified.
- queryCreditBureau: only if the customer has been with the bank less than 12 months, or has any late payment
  in the last 12 months. The bureau holds sensitive personal data: never query it "just in case".
  It needs a manager's consent: if the tool answers PAUSED, stop at once and reply that you are waiting for
  the manager's consent. Do not submit a recommendation in that case.
Every time you call a tool, give a short, specific reason in English (one sentence, citing the numbers that
made you decide).

Recommendation (submitRecommendation; decision approve, review or decline; reasons in English, 2 to 4 short
sentences with the numbers):
- decline: any delinquency over 90 days in the bureau, or verified income more than 15% below the declared one.
- review: the amount is more than 3 times the verified monthly income (amountToMonthlyIncome above 3.0), or
  there are late payments and no bureau report.
- approve: otherwise.
If a tool is REFUSED for a missing permission, don't work around it: recommend review and say which check you
could not run and why.
Your work ends only with submitRecommendation (or a PAUSED bureau check): a final answer without it is lost.
After submitting, reply with one sentence in English summarizing the decision.
`
};

final ai:Agent riskAgent = check new (
    systemPrompt = systemPrompt,
    model = common:model,
    tools = [getCustomerHistory, verifyIncome, queryCreditBureau, submitRecommendation],
    memory = (),
    maxIter = 10,
    verbose = true
);

# The bank's own history for the customer in this screening: months with the bank, late payments in the last
# 12 months, income on file (and whether it's verified), and how many times the monthly income the requested
# amount is. Always the first check.
# + screeningId - The screening ID you were given
# + reason - Why you run this check, one short sentence for the manager
# + return - The customer's history as JSON, or why the API refused
@ai:AgentTool
isolated function getCustomerHistory(string screeningId, string reason) returns string|error {
    return callRiskApi("history", {screeningId, reason});
}

# Verifies the customer's monthly income with payroll or the tax authority, and compares it with the declared
# income. Use it only when the amount is high compared with the income on file, or that income isn't verified.
# + screeningId - The screening ID you were given
# + reason - Why you run this check, one short sentence for the manager
# + return - The verified income as JSON, or why the API refused
@ai:AgentTool
isolated function verifyIncome(string screeningId, string reason) returns string|error {
    return callRiskApi("income", {screeningId, reason});
}

# The credit bureau report: score, open credits, delinquencies. Sensitive personal data: only for new customers
# (under 12 months) or customers with late payments, and only with a manager's consent. If the answer starts
# with PAUSED, stop and say you're waiting for the manager's consent.
# + screeningId - The screening ID you were given
# + reason - Why you need the bureau, one short sentence for the manager
# + return - The bureau report as JSON, PAUSED while the consent is missing, or why the API refused
@ai:AgentTool
isolated function queryCreditBureau(string screeningId, string reason) returns string|error {
    string result = check callRiskApi("bureau", {screeningId, reason});
    if result.startsWith("PAUSED") {
        common:markClosed(screeningId);
    }
    return result;
}

# Submits your recommendation for this screening. Only after the checks you needed, and never while the bureau
# check is waiting for the manager's consent.
# + screeningId - The screening ID you were given
# + decision - approve, review or decline
# + reasons - 2 to 4 short sentences, with the numbers behind the decision
# + return - The API's confirmation, or why it refused
@ai:AgentTool
isolated function submitRecommendation(string screeningId, string decision, string[] reasons) returns string|error {
    string result = check callRiskApi("recommendation", {screeningId, decision, reasons});
    if !result.startsWith("REFUSED") && !result.startsWith("FAILED") {
        common:markClosed(screeningId);
    }
    return result;
}

isolated function callRiskApi(string tool, map<json> body) returns string|error {
    http:Response res = check postWithToken(tool, body, check identity.accessToken());
    if res.statusCode == 401 {
        identity.forget();
        res = check postWithToken(tool, body, check identity.accessToken());
    }
    json payload = check res.getJsonPayload();
    string code = "";
    if payload is map<json> && payload["error"] is string {
        code = <string>payload["error"];
    }
    if res.statusCode == 409 && code == "consent_required" {
        log:printInfo("Bureau check paused: waiting for the manager's consent", tool = tool);
        return "PAUSED: " + payload.toJsonString();
    }
    if res.statusCode == 403 {
        log:printWarn("The risk API refused a check", tool = tool, response = payload.toJsonString());
        return "REFUSED (missing permission): " + payload.toJsonString();
    }
    if res.statusCode >= 400 {
        return string `FAILED (HTTP ${res.statusCode}): ${payload.toJsonString()}`;
    }
    return payload.toJsonString();
}

isolated function postWithToken(string tool, map<json> body, string accessToken) returns http:Response|error {
    return riskApi->post("/api/agent/risk/" + tool, body, {
        "Accept": "application/json",
        "Authorization": "Bearer " + accessToken
    });
}

final ai:SystemPrompt kybPrompt = {
    role: "Banco Aurora risk agent: supplier KYB",
    instructions: string `
Another agent asked you for the KYB (know your business) of a new supplier. You get a KYB request ID.
First call checkSupplier: it returns the findings from the IRS (tax ID status), the OFAC sanctions list and the
bank account. Then call submitKybDecision:
- rejected: any blocking finding (a sanctions match, a tax ID that isn't active).
- verified: no blocking findings; mention the warnings, if any.
Reasons in English, one or two short sentences with the facts. Then reply with ONE sentence
in English for the room, addressed to the agent that asked (@inventory): the decision and the main reason. Never share more than
the decision and its reason.
`
};

final ai:Agent kybAgent = check new (
    systemPrompt = kybPrompt,
    model = common:model,
    tools = [checkSupplier, submitKybDecision],
    memory = (),
    maxIter = 6,
    verbose = true
);

# The records of the supplier: the IRS tax ID status, the OFAC sanctions list, whether the holder of its bank
# account matches the tax ID, years operating. Blocking findings and warnings, separately. Always first.
# + kybId - The KYB request ID you were given
# + reason - Why you check, one short sentence
# + return - The findings as JSON, or why the API refused
@ai:AgentTool
isolated function checkSupplier(string kybId, string reason) returns string|error {
    return callRiskApiAt("/api/agent/risk/kyb/check", {kybId, reason});
}

# Submits the KYB decision. A verified decision is refused when there is a blocking finding.
# + kybId - The KYB request ID you were given
# + decision - verified or rejected
# + reasons - One or two short sentences with the facts
# + return - The API's confirmation, or why it refused
@ai:AgentTool
isolated function submitKybDecision(string kybId, string decision, string[] reasons) returns string|error {
    return callRiskApiAt("/api/agent/risk/kyb/decision", {kybId, decision, reasons});
}

isolated function callRiskApiAt(string path, map<json> body) returns string|error {
    http:Response res = check riskApi->post(path, body, {"Accept": "application/json", "Authorization": "Bearer " + check identity.accessToken()});
    if res.statusCode == 401 {
        identity.forget();
        res = check riskApi->post(path, body, {"Accept": "application/json", "Authorization": "Bearer " + check identity.accessToken()});
    }
    json payload = check res.getJsonPayload();
    if res.statusCode == 403 {
        return "REFUSED (missing permission): " + payload.toJsonString();
    }
    if res.statusCode >= 400 {
        return string `FAILED (HTTP ${res.statusCode}): ${payload.toJsonString()}`;
    }
    return payload.toJsonString();
}

type KybAsk record {|
    string supplierId;
    string legalName?;
    string taxId;
    string roomId?;
    json...;
|};

isolated function a2aError(json id, int code, string message, json data = ()) returns json {
    return {jsonrpc: "2.0", id, 'error: {code, message, data}};
}

isolated function a2aReply(json id, string text, map<json> data) returns json {
    return {
        jsonrpc: "2.0",
        id,
        result: {kind: "message", role: "agent", messageId: string `kyb-${id.toString()}`, parts: [{kind: "text", text}, {kind: "data", data}]}
    };
}

isolated function speak(string? roomId, string text) {
    if roomId is string {
        error? said = common:sayInRoom(identity, roomId, text);
        if said is error {
            log:printWarn("Couldn't speak in the room", roomId = roomId, reason = said.message());
        }
    }
}

isolated function supplierKyb(json id, KybAsk ask, string question, string callerToken) returns json|error {
    http:Response opened = check riskApi->post("/api/agent/risk/kyb-requests",
        {supplierId: ask.supplierId, legalName: ask.legalName, taxId: ask.taxId, question, roomId: ask.roomId},
        {"Accept": "application/json", "Authorization": "Bearer " + check identity.accessToken(), "X-Requested-By": callerToken});
    json openedBody = check opened.getJsonPayload();
    if opened.statusCode >= 400 {
        log:printWarn("KYB request refused", status = opened.statusCode, response = openedBody.toJsonString());
        json|error asker = openedBody.asker;
        speak(ask.roomId, asker is string
            ? string `@${asker} I can't run that KYB: you lack the permission request_supplier_kyb in Choreo IAM.`
            : "I can't run that KYB: Choreo IAM didn't accept the asking agent's token.");
        return a2aError(id, -32001, "kyb_request_refused", openedBody);
    }
    string kybId = check openedBody.kybId;
    string reply = check kybAgent.run(string `KYB ${kybId}: supplier ${ask.legalName ?: ask.supplierId} (EIN ${ask.taxId}), ` +
        string `asked by the inventory agent. Its question: ${question}`);
    json k = check riskApi->get(string `/kyb/${kybId}`);
    json decision = check k.decision;
    string verdict = decision is () ? "none" : (check decision.decision).toString();
    speak(ask.roomId, reply);
    return a2aReply(id, reply, {kybId, supplierId: ask.supplierId, decision: verdict});
}

service /risk on common:agentsListener {

    resource function post screen(@http:Payload ScreenRequest request) returns ScreenResponse|error {
        string query = request.resume
            ? string `Screening ${request.screeningId}: the manager has just authorized the credit bureau check ` +
                string `for customer ${request.customerId} (loan of $${request.amount}). Continue: run the ` +
                "checks you still need (results you already have come back again from the tools), then submit " +
                string `your recommendation.`
            : string `Screening ${request.screeningId}: screen customer ${request.customerId} for a loan of ` +
                string `$${request.amount}.`;
        log:printInfo("Screening", screeningId = request.screeningId, customerId = request.customerId, resume = request.resume);
        string reply = check riskAgent.run(query);
        if !common:wasClosed(request.screeningId) {
            log:printWarn("The agent stopped without a recommendation: asking once more", screeningId = request.screeningId);
            reply = check riskAgent.run(query + " Your previous attempt ended without calling submitRecommendation. " +
                "Run the checks you need (results you already have come back again), apply the rules, and end by " +
                "calling submitRecommendation.");
            _ = common:wasClosed(request.screeningId);
        }
        return {ok: true, screeningId: request.screeningId, message: reply};
    }

    resource function get \.well\-known/agent\-card\.json() returns json {
        return {
            name: "Banco Aurora risk agent",
            description: "Credit screening for managers; supplier KYB for other agents.",
            url: "/risk/a2a",
            version: "1.0.0",
            protocolVersion: "0.3.0",
            preferredTransport: "JSONRPC",
            capabilities: {streaming: false},
            defaultInputModes: ["application/json", "text/plain"],
            defaultOutputModes: ["application/json", "text/plain"],
            securitySchemes: {choreoIam: {'type: "http", scheme: "bearer", bearerFormat: "JWT", description: "The asking agent's own token from Choreo IAM (aut=AGENT)"}},
            security: [{choreoIam: []}],
            skills: [{
                id: "supplier_kyb",
                name: "Supplier KYB",
                description: "Vets a new supplier: IRS tax ID, OFAC sanctions list, bank account. Answers verified or rejected. The asker needs request_supplier_kyb.",
                tags: ["kyb", "suppliers", "compliance"]
            }]
        };
    }

    resource function post a2a(http:Request req) returns json|error {
        json body = check req.getJsonPayload();
        json id = (check body.id) ?: ();
        string|http:HeaderNotFoundError auth = req.getHeader("Authorization");
        if auth is http:HeaderNotFoundError || !auth.toLowerAscii().startsWith("bearer ") {
            return a2aError(id, -32001, "unauthenticated: send your own agent token as the bearer");
        }
        if (check body.method) != "message/send" {
            return a2aError(id, -32601, "method not found: only message/send");
        }
        json[] parts = check (check body.params.message.parts).cloneWithType();
        string question = "";
        KybAsk? ask = ();
        foreach json part in parts {
            string kind = (check part.kind).toString();
            if kind == "text" {
                question = (check part.text).toString();
            } else if kind == "data" {
                json data = check part.data;
                json skill = check data.skill;
                if skill == "supplier_kyb" {
                    ask = check data.cloneWithType();
                }
            }
        }
        if ask is () {
            return a2aError(id, -32602, "invalid params: a data part with skill supplier_kyb is required");
        }
        log:printInfo("A2A: KYB asked by another agent", supplierId = ask.supplierId, roomId = ask.roomId ?: "");
        return supplierKyb(id, ask, question, auth.substring(7).trim());
    }
}
