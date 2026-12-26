const roster = document.querySelector("#officers");
const feedback = document.querySelector("#feedback");
const bulk = document.querySelector("#bulk");
const labels = {
  checking: "Checking access…",
  "sign-in": "WorkOS approval needed",
  unavailable: "Access check unavailable",
  verified: "Issue read verified",
  approval: "Waiting for WorkOS approval",
  verifying: "Checking issue access…",
  expired: "Approval expired",
  failed: "Approval or issue check failed",
};
const canStart = new Set(["sign-in", "expired", "failed", "unavailable"]);
let displayed = "";
let busy = false;

function element(tag, value, className = "") {
  const node = document.createElement(tag);
  node.textContent = value;
  node.className = className;
  return node;
}

function row(officer) {
  const node = element("article", "", "officer");
  const status = element("span", labels[officer.state], "status " + officer.state);
  if (officer.checked) {
    status.title = new Date(officer.checked * 1000).toLocaleString();
  }
  const action = element("div", "", "action");
  if (officer.state === "approval") {
    const link = element("a", "Approve in WorkOS", "approve");
    link.href = officer.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    action.append(element("code", officer.code), link);
  } else if (canStart.has(officer.state)) {
    const button = element("button", "Start approval");
    button.type = "button";
    button.ariaLabel = "Start approval for " + officer.name;
    button.addEventListener("click", () => update(officer.id));
    action.append(button);
  }
  node.append(element("strong", officer.name), status, action);
  return node;
}

async function update(officer) {
  if (busy) return;
  busy = true;
  bulk.disabled = true;
  try {
    const response = officer === undefined ? await fetch("status") : await fetch("start", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({officer}),
    });
    if (!response.ok) throw new Error("Access request failed");
    const values = await response.json();
    const snapshot = JSON.stringify(values);
    if (displayed !== snapshot) {
      roster.replaceChildren(...values.map(row));
      displayed = snapshot;
    }
    bulk.disabled = !values.some((entry) => canStart.has(entry.state));
    feedback.hidden = true;
  } catch {
    feedback.textContent = "Could not load officer access. Retrying…";
    feedback.hidden = false;
  } finally {
    busy = false;
  }
}

bulk.addEventListener("click", () => update(""));
update();
setInterval(update, 5000);
