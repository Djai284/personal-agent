import { defineRailway, github, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "app";
export default defineRailway(() => {
  const app = service("app", {
    // Deploy every push to main, once GitHub checks (.github/workflows/ci.yml) pass.
    source: github("Djai284/personal-agent", { branch: "main", checkSuites: true }),
    build: { buildEnvironment: "V3", builder: "RAILPACK" },
    start: "npm start",
    healthcheck: "/health",
    healthcheckTimeout: 60,
    replicas: { "sfo": 1 },
  });

  return project("agentphone-personal-agent", {
    variables: { managed: false },
    resources: [app],
  });
});
