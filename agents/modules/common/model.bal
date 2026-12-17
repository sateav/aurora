import ballerina/ai;
import ballerinax/ai.anthropic;
import ballerinax/ai.openai;

# "openai" or "anthropic".
configurable string modelProvider = "openai";
configurable string apiKey = ?;
# Empty: gpt-5.4 for OpenAI, claude-haiku-5-5 for Anthropic.
configurable string modelName = "";

# The model every agent thinks with.
public final ai:ModelProvider model = check newModel();

function newModel() returns ai:ModelProvider|error {
    if modelProvider == "openai" {
        string name = modelName == "" ? "gpt-5.4" : modelName;
        // Tools and reasoning together need OpenAI's Responses API: Chat Completions refuses them.
        openai:ModelProvider provider = check new (apiKey, check name.ensureType(openai:OPEN_AI_MODEL_NAMES),
            maxTokens = 4096, reasoningEffort = openai:LOW, apiType = openai:RESPONSES);
        return provider;
    }
    if modelProvider == "anthropic" {
        string name = modelName == "" ? "claude-haiku-5-5" : modelName;
        anthropic:ModelProvider provider = check new (
            apiKey,
            check name.ensureType(anthropic:ANTHROPIC_MODEL_NAMES),
            retryConfig = {count: 3, interval: 1, backOffFactor: 2.0, maxWaitInterval: 8, statusCodes: [429, 500, 502, 503, 504, 529]}
        );
        return provider;
    }
    return error(string `modelProvider is "${modelProvider}": use "openai" or "anthropic"`);
}
