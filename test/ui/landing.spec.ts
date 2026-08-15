import { test, expect, type Page, type ConsoleMessage } from "@playwright/test";

/**
 * The landing page is the first thing a human (recruiter, interviewer) sees at
 * the live URL. These checks are about it being *credible*: it renders, it is
 * error-free, its links go somewhere, and it is readable on a laptop and on a
 * phone.
 */

interface PageProblems {
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  badResponses: string[];
}

/** Attach listeners that record anything the browser considers broken. */
function watch(page: Page): PageProblems {
  const problems: PageProblems = {
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    badResponses: [],
  };

  page.on("console", (msg: ConsoleMessage) => {
    if (msg.type() === "error") problems.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => problems.pageErrors.push(err.message));
  page.on("requestfailed", (req) =>
    problems.failedRequests.push(
      `${req.method()} ${req.url()} — ${req.failure()?.errorText ?? "failed"}`,
    ),
  );
  page.on("response", (res) => {
    // The favicon is not served and browsers always ask for it; that 404 is
    // noise, not a defect in the page.
    if (res.status() >= 400 && !res.url().endsWith("/favicon.ico")) {
      problems.badResponses.push(`${res.status()} ${res.url()}`);
    }
  });

  return problems;
}

test.describe("landing page", () => {
  test("renders the project with no console errors or failed requests", async ({ page }) => {
    const problems = watch(page);

    const response = await page.goto("/", { waitUntil: "networkidle" });

    expect(response?.status()).toBe(200);
    expect(response?.headers()["content-type"]).toContain("text/html");

    await expect(page).toHaveTitle(/Holdfast/i);
    await expect(page.getByRole("heading", { name: "Holdfast", level: 1 })).toBeVisible();
    await expect(page.getByText("● live")).toBeVisible();

    expect(problems.consoleErrors, "console errors").toEqual([]);
    expect(problems.pageErrors, "uncaught page errors").toEqual([]);
    expect(problems.failedRequests, "failed network requests").toEqual([]);
    expect(problems.badResponses, "4xx/5xx responses").toEqual([]);
  });

  test("shows live stock read from the database, not a placeholder", async ({ page }) => {
    await page.goto("/");

    const table = page.locator("table");
    await expect(table).toBeVisible();
    await expect(table.locator("thead th")).toHaveText([
      "SKU",
      "Available",
      "Reserved",
    ]);

    const rows = table.locator("tbody tr");
    await expect(rows.first()).toBeVisible();
    expect(await rows.count()).toBeGreaterThan(0);

    // Real rows, not the fallback. If the query throws, the route silently
    // renders a "database waking up" placeholder — which still looks like a
    // table, so assert the placeholder text is absent.
    const body = (await page.locator("body").innerText()).toLowerCase();
    expect(body).not.toContain("database waking up");
    expect(body).not.toContain("catalog seeding");

    // Every row is a SKU plus two numbers.
    const cells = await rows.first().locator("td").allInnerTexts();
    expect(cells).toHaveLength(3);
    expect(cells[0]!.trim()).not.toBe("");
    expect(Number(cells[1])).not.toBeNaN();
    expect(Number(cells[2])).not.toBeNaN();
  });

  test("the stock table is stably ordered across reloads", async ({ page }) => {
    // `LIMIT 8` without an ORDER BY lets Postgres return whichever rows it
    // likes, so the showcase table could reshuffle on every refresh.
    await page.goto("/");
    const first = await page.locator("table tbody tr td:first-child").allInnerTexts();

    await page.reload();
    const second = await page.locator("table tbody tr td:first-child").allInnerTexts();

    expect(second).toEqual(first);
    expect([...first].sort()).toEqual(first);
  });

  test("documents the endpoints the API actually serves", async ({ page }) => {
    await page.goto("/");
    const body = await page.locator("body").innerText();

    for (const endpoint of [
      "POST /reserve",
      "POST /reserve-basket",
      "GET /healthz",
      "GET /metrics",
    ]) {
      expect(body, `landing page should mention ${endpoint}`).toContain(endpoint);
    }
  });

  test("the copy-paste curl example targets a SKU that exists", async ({ page, request }) => {
    await page.goto("/");
    const snippet = await page.locator("pre").first().innerText();

    const sku = /"sku"\s*:\s*"([^"]+)"/.exec(snippet)?.[1];
    expect(sku, "curl example should contain a sku").toBeTruthy();

    // The example is the first thing a visitor runs. Point it at a real SKU.
    const res = await request.get(`/inventory/${sku}`);
    expect(res.status(), `landing page advertises unknown SKU "${sku}"`).toBe(200);
  });

  test("every image loads", async ({ page }) => {
    await page.goto("/", { waitUntil: "networkidle" });

    const broken = await page.evaluate(() =>
      Array.from(document.images)
        .filter((img) => !img.complete || img.naturalWidth === 0)
        .map((img) => img.currentSrc || img.src),
    );

    expect(broken, "images that failed to load").toEqual([]);
  });

  test("no broken links", async ({ page, request }) => {
    await page.goto("/");

    const hrefs = await page.evaluate(() =>
      Array.from(document.querySelectorAll("a[href]")).map(
        (a) => (a as HTMLAnchorElement).href,
      ),
    );
    expect(hrefs.length, "the page should link somewhere").toBeGreaterThan(0);

    const broken: string[] = [];
    for (const href of hrefs) {
      const url = new URL(href);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;

      const sameOrigin = url.port === new URL(page.url()).port;
      if (sameOrigin) {
        const res = await request.get(url.pathname);
        if (res.status() >= 400) broken.push(`${res.status()} ${href}`);
        continue;
      }
      // External link: check it, but treat a network failure as "offline", not
      // as a defect in this page — the suite must not depend on github.com.
      try {
        const res = await fetch(href, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status >= 400) broken.push(`${res.status} ${href}`);
      } catch {
        test.info().annotations.push({
          type: "skipped-link",
          description: `could not reach ${href} (offline?)`,
        });
      }
    }

    expect(broken, "links returning 4xx/5xx").toEqual([]);
  });
});

test.describe("responsive", () => {
  for (const { name, width, height } of [
    { name: "laptop 1440", width: 1440, height: 900 },
    { name: "phone 390", width: 390, height: 844 },
  ]) {
    test(`is readable at ${name}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto("/", { waitUntil: "networkidle" });

      // Nothing spills sideways — the classic mobile failure.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow, "page scrolls horizontally").toBeLessThanOrEqual(1);

      // The headline and the stock table are on screen and legible.
      await expect(page.getByRole("heading", { name: "Holdfast", level: 1 })).toBeVisible();
      await expect(page.locator("table")).toBeVisible();

      const fontSize = await page.evaluate(() =>
        parseFloat(getComputedStyle(document.body).fontSize),
      );
      expect(fontSize, "body text too small to read").toBeGreaterThanOrEqual(14);

      // Wide content (the curl block) must scroll inside its own box rather
      // than pushing the page out.
      const preOverflows = await page.evaluate(() =>
        Array.from(document.querySelectorAll("pre")).some(
          (el) => el.getBoundingClientRect().right > window.innerWidth + 1,
        ),
      );
      expect(preOverflows, "a <pre> block overflows the viewport").toBe(false);
    });
  }
});
