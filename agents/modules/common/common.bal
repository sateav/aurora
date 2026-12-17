import ballerina/http;
import ballerina/crypto;
import ballerina/log;
import ballerina/time;
import ballerina/url;
import ballerina/uuid;
import ballerina/lang.regexp as regexp;

configurable int port = 9010;
configurable string host = "127.0.0.1";

configurable string agentAuthBaseUrl = ?;
configurable string isServerCertPath = ?;

configurable string chatBaseUrl = "http://127.0.0.1:9001/chat";

# The one listener every agent's service attaches to: /inventory, /risk, /health.
public listener http:Listener agentsListener = new (port, host = host);

final http:Client isClient = check new (agentAuthBaseUrl, {
    timeout: 30,
    secureSocket: {
        cert: isServerCertPath,
        verifyHostName: false
    }
});

final http:Client chatClient = check new (chatBaseUrl, {timeout: 10});

# Says something in the agents' room, as this agent: with its own token, so the room names it by its role in IS
# (no agent can speak as another).
# + identity - The agent that speaks
# + roomId - The room
# + text - What it says
# + return - An error if the room refused or can't be reached
public isolated function sayInRoom(AgentIdentity identity, string roomId, string text) returns error? {
    string path = string `/api/agent/rooms/${check url:encode(roomId, "UTF-8")}/messages`;
    http:Response res = check postToRoom(path, text, check identity.accessToken());
    if res.statusCode == 401 {
        identity.forget();
        res = check postToRoom(path, text, check identity.accessToken());
    }
    if res.statusCode >= 400 {
        json|error body = res.getJsonPayload();
        return error(string `the room refused the message (HTTP ${res.statusCode}): ${body is json ? body.toJsonString() : ""}`);
    }
}

isolated function postToRoom(string path, string text, string accessToken) returns http:Response|error {
    return chatClient->post(path, {text}, {"Accept": "application/json", "Authorization": "Bearer " + accessToken});
}

# One agent's credentials in Choreo IAM: its application, the API resource and scopes it asks for, and its own
# agent ID and secret.
# + clientId - The client ID of the agent's application in IS (app-native authentication on)
# + redirectUri - The redirect URI registered on that application; never actually called (response_mode=direct)
# + 'resource - The identifier of the API resource that holds the agent's scopes
# + scopes - What the agent ASKS IS for, space-separated. IS grants only these, and only what its app and role allow.
# + agentId - The agent's ID in IS
# + secret - The agent's secret
# + reuseToken - false: a fresh login per task (IS changes show on the next one); true: reuse the token until expiry
public type AgentCredentials record {|
    string clientId;
    string redirectUri;
    string 'resource;
    string scopes;
    string agentId;
    string secret;
    boolean reuseToken = false;
|};

type CachedToken readonly & record {|
    string accessToken;
    decimal expiresAt;
|};

# An agent, as Choreo IAM knows it. Hands out the agent's access token: a fresh login per task by default,
# so the token carries what IS allows right now. The lock serializes concurrent logins of the same agent.
public isolated class AgentIdentity {
    private final string name;
    private final AgentCredentials & readonly credentials;
    private CachedToken? cached = ();

    # Creates the identity; nothing is sent to IS until the first token is asked for.
    # + name - The agent's name, for the logs
    # + credentials - Its credentials in Choreo IAM
    public isolated function init(string name, AgentCredentials & readonly credentials) {
        self.name = name;
        self.credentials = credentials;
    }

    # The agent's access token.
    # + return - The token, or why IS didn't give one
    public isolated function accessToken() returns string|error {
        lock {
            CachedToken? cached = self.cached;
            if self.credentials.reuseToken && cached is CachedToken && time:monotonicNow() < cached.expiresAt {
                return cached.accessToken;
            }
            TokenResponse token = check loginAsAgent(self.credentials);
            int lifetime = token.expires_in ?: 300;
            int usable = lifetime > 120 ? lifetime - 60 : lifetime / 2;
            self.cached = {accessToken: token.access_token, expiresAt: time:monotonicNow() + <decimal>usable};
            log:printInfo("Agent logged in to Choreo IAM", agent = self.name, expiresInSeconds = lifetime,
                    grantedScopes = token.scope ?: "");
            warnAboutMissingScopes(self.name, self.credentials.scopes, token.scope ?: "");
            return token.access_token;
        }
    }

    # Drops the cached token: the next call logs in again (after a 401, for instance).
    public isolated function forget() {
        lock {
            self.cached = ();
        }
    }
}

type Authenticator record {|
    string authenticatorId;
    string authenticator?;
    string idp?;
    json...;
|};

type NextStep record {|
    string stepType?;
    Authenticator[] authenticators?;
    json messages?;
    json...;
|};

type AuthorizeResponse record {|
    string flowId;
    string flowStatus?;
    NextStep nextStep?;
    json...;
|};

type AuthData record {|
    string code?;
    json...;
|};

type AuthnResponse record {|
    string code?;
    AuthData authData?;
    string flowStatus?;
    NextStep nextStep?;
    json...;
|};

type TokenResponse record {|
    string access_token;
    string token_type?;
    int expires_in?;
    string scope?;
    json...;
|};

isolated function warnAboutMissingScopes(string agent, string askedScopes, string grantedScopes) {
    string[] granted = re `\s+`.split(grantedScopes.trim());
    string[] missing = from string scope in re `\s+`.split(askedScopes.trim())
        where scope != "" && granted.indexOf(scope) is ()
        select scope;
    if missing.length() > 0 {
        log:printWarn("Choreo IAM did not grant every scope the agent asked for. Check that the scope exists on the " +
                "agent's API resource, is authorized for the agent's application, and is given to the agent's role.",
                agent = agent, missingScopes = joinStrings(missing));
    }
}

isolated function loginAsAgent(AgentCredentials & readonly c) returns TokenResponse|error {
    string codeVerifier = generateCodeVerifier();

    json authorizeJson = check postFormToIs("authorize", "/oauth2/authorize", check formBody({
        client_id: c.clientId,
        response_type: "code",
        redirect_uri: c.redirectUri,
        scope: c.scopes,
        response_mode: "direct",
        'resource: c.'resource,
        code_challenge: generateCodeChallenge(codeVerifier),
        code_challenge_method: "S256"
    }));
    AuthorizeResponse authorize = check authorizeJson.cloneWithType();
    Authenticator[] authenticators = authorize.nextStep?.authenticators ?: [];
    if authenticators.length() == 0 {
        return error(string `authorize returned no authenticators (flowStatus=${authorize.flowStatus ?: "unknown"}). ` +
            "Check that the app allows app-native authentication.");
    }

    map<json> authnBody = {
        flowId: authorize.flowId,
        selectedAuthenticator: {
            authenticatorId: authenticators[0].authenticatorId,
            params: {username: c.agentId, password: c.secret}
        }
    };
    json authnJson = check postJsonToIs("authn", "/oauth2/authn", authnBody);
    AuthnResponse authn = check authnJson.cloneWithType();

    string? code = authn.authData?.code;
    if code is () && authn.flowStatus == "SUCCESS_COMPLETED" {
        code = authn.code;
    }
    if code is () || code.length() == 0 {
        json reason = authn.nextStep?.messages ?: authn.code;
        return error(string `authn did not return an authorization code (flowStatus=${authn.flowStatus ?: "unknown"}): ` +
            reason.toJsonString());
    }

    json tokenJson = check postFormToIs("token", "/oauth2/token", check formBody({
        grant_type: "authorization_code",
        client_id: c.clientId,
        code: code,
        code_verifier: codeVerifier,
        redirect_uri: c.redirectUri,
        'resource: c.'resource
    }));
    return tokenJson.cloneWithType();
}

isolated function postFormToIs(string step, string path, string formEncodedBody) returns json|error {
    http:Request req = new;
    req.setTextPayload(formEncodedBody, "application/x-www-form-urlencoded");
    return sendToIs(step, path, req);
}

isolated function postJsonToIs(string step, string path, map<json> body) returns json|error {
    http:Request req = new;
    req.setJsonPayload(body);
    return sendToIs(step, path, req);
}

isolated function sendToIs(string step, string path, http:Request req) returns json|error {
    req.setHeader("Accept", "application/json");
    http:Response res = check isClient->post(path, req);
    json|error payload = res.getJsonPayload();
    if res.statusCode >= 400 {
        string detail = payload is json ? payload.toJsonString() : string `HTTP ${res.statusCode}`;
        return error(string `${step} failed (HTTP ${res.statusCode}): ${detail}`);
    }
    return payload;
}

isolated function formBody(map<string> fields) returns string|error {
    string[] parts = [];
    foreach [string, string] [name, value] in fields.entries() {
        parts.push(name + "=" + check url:encode(value, "UTF-8"));
    }
    return string:'join("&", ...parts);
}

isolated function generateCodeVerifier() returns string {
    string verifier = "";
    while verifier.length() < 64 {
        verifier += regexp:replaceAll(re `-`, uuid:createRandomUuid(), "");
    }
    return verifier.substring(0, 64);
}

isolated function generateCodeChallenge(string verifier) returns string {
    return base64UrlEncode(crypto:hashSha256(verifier.toBytes()));
}

isolated function base64UrlEncode(byte[] value) returns string {
    string encoded = value.toBase64();
    encoded = regexp:replaceAll(re `\+`, encoded, "-");
    encoded = regexp:replaceAll(re `/`, encoded, "_");
    return regexp:replaceAll(re `=+$`, encoded, "");
}

# A list for a log line or a summary: comma-separated, or "none".
# + values - The values
# + return - The values joined
public isolated function joinStrings(string[] values) returns string {
    return values.length() == 0 ? "none" : string:'join(", ", ...values);
}

isolated map<boolean> closed = {};

# Records that a task ended the way it must: a recommendation, a pause for consent, or a finished restock run.
# + id - The screening or restock run ID
public isolated function markClosed(string id) {
    lock {
        closed[id] = true;
    }
}

# Whether the task was closed, and forgets it.
# + id - The screening or restock run ID
# + return - True if the agent closed the task
public isolated function wasClosed(string id) returns boolean {
    lock {
        return closed.removeIfHasKey(id) ?: false;
    }
}
