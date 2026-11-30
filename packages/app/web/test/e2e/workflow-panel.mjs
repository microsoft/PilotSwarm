// Owner 2026-11-30T04:30Z: selecting a node only selects it; the Workflow panel opens from its own tabs (Panes on a phone).
// openWorkflowPanel(tab, name) opens the panel at `name` ("Node", "Log", "Variables", "Revisions", "Test") the way a person
// does: the tab of that name, or Panes first when the tab's compact header has it.
import { expect } from "@playwright/test";

export async function openWorkflowPanel(tab, name = "Node") {
    const tabs = tab.getByRole("tablist", { name: "Workflow panel" });
    if (!(await tabs.count())) {
        const panes = tab.getByRole("button", { name: "Panes", exact: true }).filter({ visible: true });
        await expect(panes).toHaveCount(1);
        await panes.click();
    }
    const button = tabs.getByRole("tab", { name, exact: true });
    await expect(button).toBeVisible();
    if ((await button.getAttribute("aria-selected")) !== "true") await button.click();
    await expect(button).toHaveAttribute("aria-selected", "true");
}

/** A click on a step's card selects it (only), then its Node panel opens from its tab. */
export async function selectAndOpenNode(tab, id) {
    const card = tab.getByRole("button", { name: `Inspect ${id}`, exact: true }).filter({ visible: true }).first();
    await card.click();
    await openWorkflowPanel(tab, "Node");
    return card;
}

/**
 * A click on a step's card, then its Node panel opened from its tab, as the old click did (owner 2026-11-30T04:30Z: a click
 * only selects; the panel opens from its own tabs, Panes on a phone).
 */
export async function clickNode(card) {
    await card.click();
    const tab = card.locator("xpath=ancestor::section[contains(concat(' ', normalize-space(@class), ' '), ' ps-wf-tab ')][1]");
    await openWorkflowPanel(tab, "Node");
}
