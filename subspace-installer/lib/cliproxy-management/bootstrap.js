// The upstream panel expects a non-empty value. This public marker selects the
// gateway session path; the web view's HttpOnly cookie authorises the request.
(() => {
  "use strict";
  if (location.pathname !== "/paired-management.html") return;

  const marker = "subspace-managed-session";
  const observer = new MutationObserver(trySignIn);
  const stop = () => observer.disconnect();
  const timer = setTimeout(stop, 10000);

  function trySignIn() {
    const fields = document.querySelectorAll("form input[type=password]");
    if (fields.length !== 1) return;
    const field = fields[0];
    const form = field.form;
    if (!form || field.value) return;
    const submit = form.querySelector('button[type="submit"]');
    if (!submit) return;
    clearTimeout(timer);
    stop();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, marker);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    // Let the controlled form apply the input before it reads the value.
    requestAnimationFrame(() => {
      if (form.isConnected && field.value === marker && !submit.disabled) form.requestSubmit(submit);
    });
  }

  observer.observe(document.documentElement, { childList: true, subtree: true });
  trySignIn();
})();
