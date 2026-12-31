/**
 * Built-in tools of the Copilot CLI that take bare text, not an object. The CLI lists them without fields. A session with a
 * sandbox declares every tool as a function, so the model gets one text field, and the sandbox gets the bare text.
 */
import { ToolsSandboxError, type CatalogToolDescriptor } from "./tools-sandbox.js";

const TEXT_TOOLS: ReadonlyMap<string, { readonly description: string; readonly input: string }> = new Map([
    ["apply_patch", {
        description: "Use the `apply_patch` tool to edit files. For each file, the patch has a line `*** Add File: <path>`, `*** Update File: <path>` "
            + "or `*** Delete File: <path>`; new lines start with +, removed lines with -, and unchanged lines around them with a space.",
        input: "The whole patch, from *** Begin Patch to *** End Patch.",
    }],
]);

/** The definition of a built-in tool as the model reads it. The CLI's own text says that the patch is not to be wrapped in JSON. */
export function declaredBuiltInTool(desc: CatalogToolDescriptor): CatalogToolDescriptor {
    const tool = TEXT_TOOLS.get(desc.name);
    if (!tool) return desc;
    const { parameters: _none, ...rest } = desc;
    return {
        ...rest,
        description: tool.description,
        inputSchema: { type: "object", properties: { input: { type: "string", description: tool.input } }, required: ["input"] },
    };
}

/** What the sandbox gets for a call: the bare text of such a tool, and the arguments of every other tool as they are. */
export function sandboxToolArguments(name: string, args: unknown): unknown {
    const tool = TEXT_TOOLS.get(name);
    if (!tool) return args;
    const input = typeof args === "string" ? args : (args as { input?: unknown } | null | undefined)?.input;
    if (typeof input === "string" && input.trim()) return input;
    throw new ToolsSandboxError({
        code: "INVALID_INPUT",
        retryable: false,
        message: `${name} takes one text field, "input": ${tool.input} This call did not run, and no file was changed.`,
    });
}
