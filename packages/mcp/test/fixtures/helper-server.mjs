// Starts a helper with pipes of its own, then keeps running.
import { spawn } from "node:child_process";

const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
	stdio: "ignore",
	detached: process.platform === "win32",
});
console.error(`helper ${helper.pid}`);
helper.unref();
setInterval(() => {}, 1000);
