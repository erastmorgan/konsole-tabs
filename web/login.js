"use strict";
const message = document.getElementById("message");
const button = document.querySelector("button");
async function login(token) {
  button.disabled = true;
  message.textContent = "Проверяю…";
  try { await check(token); } finally { button.disabled = false; }
}
async function check(token) {
  const r = await fetch("/login", {method: "POST", body: new URLSearchParams({token})}).catch(() => null);
  if (r && r.ok) {
    localStorage.setItem("konsole.key", await r.text());
    location.replace("/");
  }
  else message.textContent = r ? "Токен не подошёл" : "Сервер не отвечает";
}
document.getElementById("login").addEventListener("submit", e => {
  e.preventDefault();
  login(document.getElementById("token").value);
});
if (location.hash.length > 1) {
  const token = location.hash.slice(1);
  history.replaceState(null, "", "/login");
  login(token);
}
