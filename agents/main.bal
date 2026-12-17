import grupo_aurora/agents.common;
import grupo_aurora/agents.inventory as _;
import grupo_aurora/agents.risk as _;

service /health on common:agentsListener {
    resource function get .() returns json {
        return {status: "ok", 'service: "aurora-agents", agents: ["inventory", "risk"], room: true};
    }
}
