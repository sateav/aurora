// Every permission (scope) the APIs check. The names must match the ones created in Choreo IAM.

export const permissions = {
  getCustomers: "get_customers",
  getCreditScores: "get_credit_scores",
  getFinancingOptions: "get_financing_options",
  approveFinancing: "approve_financing",
  runAgents: "run_agents",
  getPurchaseOrders: "get_purchase_orders",
  approvePurchaseOrders: "approve_purchase_orders",
  getAuditTrail: "get_audit_trail",
  runCreditScreening: "run_credit_screening",
  approveBureauCheck: "approve_bureau_check",
};

export const sections = {
  customers: permissions.getCustomers,
  financing: permissions.getFinancingOptions,
  agents: permissions.runAgents,
  risk: permissions.runCreditScreening,
};

export const agentNames = ["inventory-agent", "risk-agent"];

export const riskAgent = {
  roles: ["risk-agent-role"],
  scopes: {
    history: "get_customer_history",
    income: "verify_income",
    bureau: "query_credit_bureau",
  },
};

export const inventoryAgent = {
  roles: ["inventory-agent"],
  reconcileScopes: ["reconcile_inventory"],
  purchasingScopes: ["create_purchase_orders"],
  kybRequestScope: "request_supplier_kyb",
};

export const kyb = {
  checkScope: "verify_supplier",
};

export const roomNames = {
  "inventory-agent": "inventory",
  "risk-agent-role": "risk",
};
