/** Where an installed Chrome, Chromium or Edge lives, and how it is started. Pure: the file system is passed in. */

import { posix, win32 } from "node:path";

export interface Machine {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
}

const MAC_APPS = ["Google Chrome", "Chromium", "Microsoft Edge"];
const LINUX_COMMANDS = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge-stable", "microsoft-edge"];
const WINDOWS_PROGRAMS = [
  ["Google", "Chrome", "Application", "chrome.exe"],
  ["Chromium", "Application", "chrome.exe"],
  ["Microsoft", "Edge", "Application", "msedge.exe"],
];

/** Every place to look, best first. */
export function chromeCandidates({ platform, env, home }: Machine): string[] {
  if (platform === "darwin") {
    return MAC_APPS.flatMap((app) => ["/Applications", posix.join(home, "Applications")].map((dir) => `${dir}/${app}.app/Contents/MacOS/${app}`));
  }
  if (platform === "win32") {
    const roots = [env["PROGRAMFILES"], env["PROGRAMFILES(X86)"], env["LOCALAPPDATA"]].filter((root): root is string => !!root);
    return WINDOWS_PROGRAMS.flatMap((path) => roots.map((root) => win32.join(root, ...path)));
  }
  // Relative PATH entries are skipped: they would run a program from the current folder.
  const dirs = (env["PATH"] ?? "").split(":").filter((dir) => dir.startsWith("/"));
  return LINUX_COMMANDS.flatMap((command) => dirs.map((dir) => posix.join(dir, command)));
}

export function findChrome(machine: Machine, isExecutable: (path: string) => boolean): string | null {
  return chromeCandidates(machine).find(isExecutable) ?? null;
}

/** Nothing here turns off the sandbox or any web security, and no port is opened. */
export function chromeArgs(profile: string, headless: boolean): string[] {
  return [
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    // The temporary profile must not use, or ask for, the person's keychain or keyring.
    "--use-mock-keychain",
    "--password-store=basic",
    ...(headless ? ["--headless=new"] : ["--new-window"]),
    "about:blank",
  ];
}
