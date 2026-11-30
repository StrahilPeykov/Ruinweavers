import { test, expect, type Page } from "@playwright/test";

const connected = (page: Page) =>
  page.waitForFunction(
    () => window.__RUINWEAVERS__.getNetworkState().status === "connected",
    undefined,
    { timeout: 35000 },
  );
const active = (page: Page) =>
  page.waitForFunction(
    () => window.__RUINWEAVERS__.getState().trial?.status === "active",
  );
async function open(page: Page) {
  await page.goto("/?scene=run&quality=lightweight");
  await page.waitForFunction(() => !!window.__RUINWEAVERS__);
}
test("a guest rejoins a live fight and recovers the checkpoint when the host leaves", async ({
  browser,
}) => {
  test.setTimeout(150000);
  const a = await browser.newContext(),
    b = await browser.newContext();
  try {
    let host = await a.newPage();
    const guest = await b.newPage();
    await open(host);
    await open(guest);
    await host.locator("#create-room").click();
    await expect(host.locator("#share-code")).toHaveValue(/^[A-Z2-9]{6}$/);
    await guest
      .locator("#room-code")
      .fill(await host.locator("#share-code").inputValue());
    await guest.locator("#join-room").click();
    await Promise.all([connected(host), connected(guest)]);
    await host.getByRole("button", { name: "Ready", exact: true }).click();
    await guest.getByRole("button", { name: "Ready", exact: true }).click();
    await active(host);
    const run = await host.evaluate(
      () => window.__RUINWEAVERS__.getState().run!.id,
    );
    await guest.reload();
    await guest.locator("#resume-room").click();
    await Promise.all([connected(host), connected(guest)]);
    await active(guest);
    expect(
      await guest.evaluate(() => window.__RUINWEAVERS__.getState().run!.id),
    ).toBe(run);
    // Arrange an encounter clear; the rewards, route votes and readiness below
    // are selected through the ordinary two-player UI.
    await host.evaluate(() => {
      const api = window.__RUINWEAVERS__;
      api.setPaused(true);
      const enemies = api
        .getState()
        .entities.filter((e: { ai?: unknown }) => e.ai);
      api.setupTestState({
        entities: enemies.map((e: { id: string }) => ({ id: e.id, hp: 0 })),
      });
      api.setPaused(false);
    });
    for (const p of [host, guest])
      await p.locator("#reward-cards button").first().click();
    for (const p of [host, guest])
      await p.locator("#route-cards button").first().click();
    const upgrades = await host.evaluate(
      () => window.__RUINWEAVERS__.getState().run.upgrades,
    );
    for (const p of [host, guest]) await p.locator("#trial-action").click();
    await guest.waitForFunction(
      () =>
        window.__RUINWEAVERS__.getState().trial.encounter === 1 &&
        window.__RUINWEAVERS__.getState().trial.status === "active",
    );
    await host.close();
    await guest.waitForFunction(
      () => {
        const session = window.__RUINWEAVERS__.getNetworkState();
        return session.role === "host" && session.status === "hosting";
      },
      undefined,
      { timeout: 35000 },
    );
    host = await a.newPage();
    await open(host);
    await host.locator("#resume-room").click();
    await Promise.all([connected(host), connected(guest)]);
    expect(
      await guest.evaluate(
        () => window.__RUINWEAVERS__.getNetworkState().actorId,
      ),
    ).toBe("mage-2");
    expect(
      await host.evaluate(
        () => window.__RUINWEAVERS__.getNetworkState().actorId,
      ),
    ).toBe("mage-1");
    expect(
      await guest.evaluate(() => window.__RUINWEAVERS__.getState().run!.id),
    ).toBe(run);
    expect(
      await guest.evaluate(
        () => window.__RUINWEAVERS__.getState().run.upgrades,
      ),
    ).toEqual(upgrades);
    for (const p of [guest, host]) await p.locator("#trial-action").click();
    await Promise.all([active(host), active(guest)]);
    expect(
      await host.evaluate(
        () => window.__RUINWEAVERS__.getState().trial.encounter,
      ),
    ).toBe(1);
    await guest.bringToFront();
    await guest.keyboard.press("Digit3");
    await host.waitForFunction(
      () =>
        window.__RUINWEAVERS__.getState().actors["mage-2"].activePrinciple ===
        "Gale",
    );
    await guest.screenshot({
      path: test.info().outputPath("recovered-fight.png"),
    });
  } finally {
    await a.close();
    await b.close();
  }
});
