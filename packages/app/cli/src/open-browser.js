import { spawn } from "node:child_process";

function spawnDetached(command, args) {
    return new Promise((resolve, reject) => {
        try {
            const child = spawn(command, args, { detached: true, stdio: "ignore" });
            child.once("error", reject);
            child.unref();
            resolve();
        } catch (error) {
            reject(error);
        }
    });
}

async function openWithPlatformOpener(target) {
    if (process.platform === "darwin") {
        await spawnDetached("open", [target]);
    } else if (process.platform === "win32") {
        await spawnDetached("cmd", ["/c", "start", "", target]);
    } else {
        await spawnDetached("xdg-open", [target]);
    }
}

export async function openUrlInDefaultBrowser(targetUrl) {
    const href = String(targetUrl || "").trim();
    if (!href) throw new Error("URL cannot be empty.");
    const parsedUrl = new URL(href);
    if (!/^https?:$/i.test(parsedUrl.protocol)) {
        throw new Error(`Unsupported URL protocol: ${parsedUrl.protocol}`);
    }
    await openWithPlatformOpener(parsedUrl.toString());
    return { url: parsedUrl.toString() };
}
