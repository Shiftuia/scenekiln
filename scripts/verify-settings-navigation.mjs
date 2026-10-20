import { chromium } from "playwright";

const baseUrl = process.env.SCENEKILN_URL ?? "http://127.0.0.1:9004/app";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();

try {
  await page.goto(`${baseUrl}/settings`, { waitUntil: "networkidle" });
  const mutations = await page.evaluate(async () => {
    const main = document.querySelector("main");
    if (!main) throw new Error("Missing <main>");
    let count = 0;
    const observer = new MutationObserver((records) => { count += records.length; });
    observer.observe(main, { attributes: true, childList: true, subtree: true });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    observer.disconnect();
    return count;
  });
  if (mutations >= 50) throw new Error(`Settings produced ${mutations} mutations in 2 seconds (expected <50)`);

  await page.getByRole("link", { name: "Facts" }).click();
  await page.getByRole("heading", { name: "Facts" }).waitFor();
  if (!page.url().endsWith("/facts")) throw new Error("Facts navigation did not update the URL");

  await page.getByRole("link", { name: "Session" }).click();
  await page.getByRole("button", { name: "Current scene" }).waitFor();
  if (!page.url().endsWith("/session")) throw new Error("Session navigation did not update the URL");

  const sceneChecks = [];
  for (const viewport of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport);
    const scene = page.getByRole("img", { name: "Current scene" });
    if (await scene.count() === 0) continue;
    const dimensions = await scene.evaluate((image) => {
      const rect = image.getBoundingClientRect();
      return { naturalRatio: image.naturalWidth / image.naturalHeight, displayRatio: rect.width / rect.height, bottom: rect.bottom, viewportHeight: window.innerHeight };
    });
    if (Math.abs(dimensions.naturalRatio - dimensions.displayRatio) / dimensions.naturalRatio > 0.02) throw new Error(`Current scene is cropped at ${viewport.width}x${viewport.height}`);
    if (dimensions.bottom > dimensions.viewportHeight) throw new Error(`Current scene exceeds the viewport at ${viewport.width}x${viewport.height}`);
    sceneChecks.push(`${viewport.width}x${viewport.height}`);
  }

  console.log(`Settings idle mutations: ${mutations}; navigation passed; current scene checked: ${sceneChecks.join(", ") || "not present"}.`);
} finally {
  await browser.close();
}
