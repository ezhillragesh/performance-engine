/** Script addresses never carry a query, the user's home folder or a path on disk. */
import { describe, expect, it } from "vitest";
import { mapLoafScripts } from "../tracker/performanceTracker.js";

const APP = "http://localhost:5173";
const captured = (script: { invoker?: string; sourceURL?: string }): unknown => {
  const { invoker, sourceURL } = mapLoafScripts([{ invoker: "x", duration: 1, ...script }])![0]!;
  return script.invoker === undefined ? sourceURL : invoker;
};

describe("captured script addresses", () => {
  it.each([
    [`${APP}/src/App.tsx?t=17#x`, `${APP}/src/App.tsx`],
    [`${APP}/app.js;jsessionid=A1B2?x=1`, `${APP}/app.js`],
    [`${APP}/app.js,token=secret`, `${APP}/app.js`],
    [`${APP}/app.js?q=a,b;c=d`, `${APP}/app.js`],
    [`${APP}/@fs/Users/jane/work/app/src/heavy.js?v=1`, "src/heavy.js"],
    ["/@fs/home/jane/app/src/heavy.js", "src/heavy.js"],
    [`${APP}/@fs/C:/Users/jane/app/src/heavy.js`, "src/heavy.js"],
    ["file:///Users/jane/site/main.js", "site/main.js"],
    ["file:///Users/jane doe/site/main.js", "site/main.js"],
    ["webpack-internal:///(app-pages-browser)/./src/app/page.tsx", "src/app/page.tsx"],
    ["webpack-internal:///(rsc)//Users/jane/app/page.tsx", "app/page.tsx"],
    [`blob:${APP}/0b1c-secret`, "blob:"],
    ["https://cdn.example.com/lib@1.2.3/lib.min.js", "https://cdn.example.com/lib@1.2.3/lib.min.js"],
  ])("sourceURL %s", (url, expected) => {
    expect(captured({ sourceURL: url })).toBe(expected);
  });

  it.each([
    [`${APP}/app.js?token=secret`, `${APP}/app.js`],
    [`${APP}/@fs/Users/jane/work/app/src/main.js`, "src/main.js"],
    [`IMG[src=${APP}/me.png?user=jane].onload`, `IMG[src=${APP}/me.png].onload`],
    ['IMG[src="/me.png?user=jane"].onload', 'IMG[src="/me.png"].onload'],
    ["BUTTON#save.onclick", "BUTTON#save.onclick"],
    ["DIV#root.onclick", "DIV#root.onclick"],
    ["Response.json.then", "Response.json.then"],
    ["TimerHandler:setTimeout", "TimerHandler:setTimeout"],
  ])("invoker %s", (invoker, expected) => {
    expect(captured({ invoker })).toBe(expected);
  });
});
