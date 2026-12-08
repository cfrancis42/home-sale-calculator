// Run with Node and Playwright available. Set CHROMIUM_PATH to use system Chromium.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');

const html = readFileSync(join(__dirname, '../index.html'), 'utf8');

test('calculator regressions in Chromium', async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined
  });
  t.after(() => browser.close());

  for (const width of [320, 375, 1280]) {
    await t.test(`sale price boundary and disclosures at ${width}px`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 850 } });
      try {
        await page.route(/^https?:/, route => route.abort());
        await page.setContent(html);
        await page.keyboard.press('Tab');
        assert.equal(await page.locator(':focus').getAttribute('id'), 'adjustedBasis');
        await page.keyboard.type('0');
        await page.locator('#payoff').fill('0.02');

        for (const [target, price, proceeds, difference] of [
          ['-0.03', '0.00', '-$0.02', '$0.01'],
          ['-0.02', '0.00', '-$0.02', '$0.00'],
          ['-0.01', '0.01', '-$0.01', '$0.00'],
          ['0.00', '0.02', '$0.00', '$0.00']
        ]) {
          await page.locator('#targetNet').fill(target);
          await page.locator('#solveBtn').press('Enter');
          assert.equal(await page.locator('#salePrice').inputValue(), price, target);
          assert.equal(await page.locator('#netProceedsOut').textContent(), proceeds, target);
          assert.equal(await page.locator('#diffOut').textContent(), difference, target);
          assert.equal(await page.locator('#resultsBox').isVisible(), true);
          await page.locator('#calcBtn').press('Enter');
          assert.equal(await page.locator('#netProceedsOut').textContent(), proceeds);
        }

        await page.locator('#commissionPct').fill('100');
        await page.locator('#solveBtn').press('Enter');
        assert.match(await page.getByRole('alert').textContent(), /cannot exceed -\$0\.02/);
        assert.equal(await page.getByRole('alert').isVisible(), true);
        assert.equal(await page.locator('#resultsBox').isVisible(), false);

        await page.locator('#commissionPct').fill('0');
        await page.locator('#targetNet').fill('999999999.98');
        await page.locator('#solveBtn').press('Enter');
        assert.equal(await page.locator('#salePrice').inputValue(), '1000000000.00');
        await page.locator('#targetNet').fill('999999999.99');
        await page.locator('#solveBtn').press('Enter');
        assert.match(await page.getByRole('alert').textContent(), /cannot exceed \$999,999,999\.98/);

        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);

        const ratios = await page.locator('.footer-note').evaluateAll(notes => {
          function luminance(color) {
            const channels = color.match(/\d+/g).map(channel => {
              const value = Number(channel) / 255;
              return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
            });
            return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
          }

          return notes.map(note => {
            const text = luminance(getComputedStyle(note).color);
            const background = luminance(getComputedStyle(note.closest('.app')).backgroundColor);
            return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
          });
        });
        assert.equal(ratios.length, 3);
        for (const ratio of ratios) assert.ok(ratio >= 5, `Contrast measured ${ratio.toFixed(2)}:1`);
        t.diagnostic(`${width}px disclosures measured ${ratios[0].toFixed(2)}:1`);
      } finally {
        await page.close();
      }
    });
  }

  await t.test('solver agrees with a brute-force cents oracle', async () => {
    const page = await browser.newPage();
    try {
      await page.route(/^https?:/, route => route.abort());
      await page.setContent(html);
      const cases = await page.evaluate(() => {
        function oracle(target, rate, costs, debt) {
          if (rate === 10_000) return target <= -costs - debt ? 0 : null;

          for (let price = 0; price <= 20_000; price++) {
            const commission = Number((BigInt(price) * BigInt(rate) + 5_000n) / 10_000n);
            if (price - commission - costs - debt >= target) return price;
          }
          throw new Error('Reachable fixture exceeded the oracle search range');
        }

        const comparisons = [];
        for (const rate of [0, 600, 3333, 5000, 9750, 9900, 9990, 9999, 10000]) {
          for (const costs of [0, 2, 18]) {
            for (const debt of [0, 2, 19, 50]) {
              for (const offset of [-1, 0, 1, 2]) {
                const target = -costs - debt + offset;
                const expected = oracle(target, rate, costs, debt);
                const inputs = {
                  adjustedBasis: 0, commissionRate: rate, sellingCosts: costs,
                  eligibleCosts: 0, payoff: debt
                };
                let actual = null;
                try {
                  actual = solveSalePrice(target, inputs).salePrice;
                } catch (error) {
                  if (!error.message.startsWith('Target cash proceeds cannot exceed')) throw error;
                }
                comparisons.push({ target, rate, costs, debt, expected, actual });
              }
            }
          }
        }
        return comparisons;
      });
      assert.equal(cases.length, 432);
      for (const { expected, actual, ...inputs } of cases) {
        assert.equal(actual, expected, JSON.stringify(inputs));
      }
    } finally {
      await page.close();
    }
  });
});
