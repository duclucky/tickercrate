import sys

from playwright.sync_api import expect, sync_playwright


origin = sys.argv[1]

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel="msedge")
    page = browser.new_page(viewport={"width": 390, "height": 844})
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))

    page.goto(origin + "/?view=create")
    group_template = page.locator("#group-template")
    group_template.locator("select").select_option("four")
    group_template.get_by_role("button", name="Apply template").click()
    expect(page.locator("#threshold")).to_have_value("6")
    expect(page.locator("#price")).to_have_value("6.52")
    page.locator('[data-amount="METAc"]').fill("0.01")
    expect(page.locator("#estimate")).to_contain_text("up to 4 stocks per basket")
    page.locator('[data-amount="AAPLc"]').fill("")
    expect(page.locator("#price")).to_have_value("6.74")
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    page.get_by_role("button", name="Review listing").click()
    review = page.get_by_role("dialog", name="Review listing")
    expect(review).to_contain_text("0.01 METAc")
    expect(review).to_contain_text("Seller fee (2%)")
    expect(review).to_contain_text("39.6312 USDC")
    expect(review).to_contain_text("verified Uniswap v3 route to USDC")
    review.get_by_role("button", name="Back to editing").click()

    page.locator("#threshold").fill("5")
    page.locator("#price").fill("9.25")
    page.get_by_role("button", name="Review listing").click()
    actual = review.get_by_role("region", name="Terms to publish")
    expect(actual).to_contain_text("9.25 USDC")
    expect(actual).to_contain_text("5 wallets")
    advice = review.get_by_text("Pricing estimates and suggested settings", exact=True)
    suggested = review.get_by_text("Suggested wallet threshold", exact=True)
    expect(suggested).to_be_hidden()
    advice.click()
    expect(suggested).to_be_visible()
    expect(advice.locator("..").get_by_text("6 wallets", exact=True)).to_be_visible()
    confirm = review.get_by_role("button", name="Fund and list test round")
    for width, height in ((320, 568), (390, 844), (1440, 900)):
        page.set_viewport_size({"width": width, "height": height})
        expect(actual).to_be_in_viewport(ratio=1)
        expect(confirm).to_be_in_viewport(ratio=1)
        assert review.evaluate("dialog => dialog.scrollWidth === dialog.clientWidth")
    page.set_viewport_size({"width": 390, "height": 844})
    previous = {row["id"] for row in page.request.get(origin + "/api/rounds").json()["rounds"]}
    confirm.click()
    expect(review).to_be_hidden()
    expect(page.locator("#status")).to_contain_text("Campaign funded and open.")
    expected = next(round for round in page.request.get(origin + "/api/rounds").json()["rounds"]
                    if round["id"] not in previous)
    funded = page.request.get(origin + "/api/round?id=" + expected["id"]).json()
    assert funded["status"] == "Open"
    assert funded["threshold"] == 5
    assert funded["price"] == "9.25"

    page.goto(origin + "/single?view=create")
    page.locator("#single-actor").select_option("0")
    single_template = page.locator("#single-template")
    single_template.locator("select").select_option("four")
    single_template.get_by_role("button", name="Apply template").click()
    page.locator("#single-setup").fill("4")
    expect(page.locator("#single-price")).to_have_attribute("placeholder", "8.76")
    page.locator("#single-planned-sales").fill("4")
    expect(page.locator("#single-price")).to_have_attribute("placeholder", "7.64")
    page.locator("#single-price").fill("6")
    expect(page.locator("#single-quote")).to_contain_text("misses the target by 1.6 USDC per sale")
    page.get_by_role("button", name="Use suggested price").click()
    expect(page.locator("#single-price")).to_have_value("7.64")
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    page.get_by_role("button", name="Review pool").click()
    expect(page.get_by_role("dialog", name="Review pool")).to_contain_text("Setup per pack at 4 planned sales")
    expect(page.get_by_role("dialog", name="Review pool")).to_contain_text("0.1528 USDC")
    assert not errors, errors

print("Edge verified Group publishing terms on mobile and desktop, Single templates, and route checks.")
