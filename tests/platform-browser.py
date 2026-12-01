import json
import sys
from datetime import datetime
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright

origin, rpc, sponsor, buyer, cutoff, adapter, managed_pool, closed_pool = sys.argv[1:]
active = sponsor
rpc_id = 0
signing_attempts = None


def wallet_call(message):
    global active, rpc_id
    method = message["method"]
    if method == "eth_requestAccounts" and not active:
        active = sponsor
    if method in ("eth_accounts", "eth_requestAccounts"):
        return [active] if active else []
    assert method in ("eth_chainId", "eth_sendTransaction")
    if method == "eth_sendTransaction" and signing_attempts is not None:
        signing_attempts.append(message["params"][0]["from"])
        raise RuntimeError("The wallet fixture blocks signing in the account-change check.")
    rpc_id += 1
    body = json.dumps({"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": message.get("params", [])})
    with urlopen(Request(rpc, data=body.encode(), headers={"Content-Type": "application/json"}), timeout=10) as response:
        result = json.load(response)
    if "error" in result:
        raise RuntimeError(result["error"]["message"])
    return result["result"]


def check_account_binding(page, pattern, button, status, next_account):
    global active, signing_attempts
    initial = active
    responses = []

    def switch_account(route):
        global active
        response = route.fetch()
        responses.append(response.status)
        active = next_account
        page.evaluate("accounts => { window.changeWalletAccounts(accounts); }", [active])
        route.fulfill(response=response)

    signing_attempts = []
    page.route(pattern, switch_account, times=1)
    try:
        button.click()
        expect(status).to_contain_text("Your account or chain changed", timeout=5000)
        assert responses == [200], responses
        assert signing_attempts == [], signing_attempts
    finally:
        signing_attempts = None
        active = initial
        page.evaluate("accounts => { window.changeWalletAccounts(accounts); }", [active])


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel="msedge")
    context = browser.new_context(viewport={"width": 1366, "height": 900})
    context.expose_function("walletFixture", wallet_call)
    context.add_init_script("""
        const listeners = new Map();
        window.ethereum = {
            request: req => window.walletFixture(req),
            on: (event, listener) => listeners.set(event, listener),
        };
        window.changeWalletAccounts = accounts => listeners.get('accountsChanged')?.(accounts);
    """)
    for route, selector, disconnected in [
        ("/", "#connect", "Connect wallet"),
        ("/?view=create", "#connect-sponsor", "Connect sponsor wallet"),
        ("/single", "#single-connect", "Connect wallet"),
    ]:
        active = None
        indicator = context.new_page()
        for pattern in ("**/api/round?*", "**/api/series", "**/api/single?*"):
            indicator.route(pattern, lambda request: request.abort("internetdisconnected"))
        indicator.goto(origin + route)
        button = indicator.locator(selector)
        expect(button).to_have_text(disconnected)
        button.click()
        expect(button).to_have_text(sponsor[:6] + "…" + sponsor[-4:], timeout=2000)
        active = buyer
        indicator.evaluate("accounts => window.changeWalletAccounts(accounts)", [buyer])
        expect(button).to_have_text(buyer[:6] + "…" + buyer[-4:], timeout=2000)
        indicator.reload()
        expect(button).to_have_text(buyer[:6] + "…" + buyer[-4:], timeout=2000)
        indicator.set_viewport_size({"width": 320, "height": 800})
        button.focus()
        button.press("Enter")
        logout = indicator.get_by_role("button", name="Logout", exact=True)
        expect(logout).to_be_in_viewport(ratio=1)
        expect(logout).to_be_focused()
        logout.press("Escape")
        expect(logout).to_be_hidden()
        expect(button).to_be_focused()
        button.click()
        logout.click()
        expect(button).to_have_text(disconnected)
        indicator.evaluate("accounts => { window.changeWalletAccounts(accounts); }", [buyer])
        expect(button).to_have_text(disconnected)
        indicator.reload()
        expect(button).to_have_text(disconnected)
        button.click()
        expect(button).to_have_text(buyer[:6] + "…" + buyer[-4:], timeout=2000)
        active = None
        indicator.evaluate("accounts => window.changeWalletAccounts(accounts)", [])
        expect(button).to_have_text(disconnected, timeout=2000)
        indicator.close()
    active = sponsor
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(origin + "/?view=create")
    expect(page.locator("#series-tools")).to_be_visible()
    page.locator("#series-name").fill("Account binding check")
    check_account_binding(page, "**/api/series/prepare?*", page.locator("#series-create"),
                          page.locator("#status"), buyer)
    if not adapter:
        expect(page.locator("#series-adapter")).to_be_hidden()
        single = context.new_page()
        single.goto(origin + "/single")
        expect(single.locator("#single-toggle-create")).to_be_visible()
        single.locator("#single-toggle-create").click()
        expect(single.locator("#single-adapter")).to_be_hidden()
        single.close()
    single = context.new_page()
    active = buyer
    catalog_path = "**/api/singles?view=market"
    pending_catalog = []
    catalog_requests = []

    def count_catalog(request):
        if request.url.endswith("/api/singles?view=market"):
            catalog_requests.append(request)

    single.on("request", count_catalog)
    single.route(catalog_path, lambda route: pending_catalog.append(route))
    with single.expect_request(catalog_path):
        single.goto(origin + "/single", wait_until="domcontentloaded")
    single.wait_for_function("document.querySelector('#single-actor').dataset.helpAttached")
    expect(single.locator("#single-form")).to_be_hidden()
    expect(single.locator("#single-actor")).to_be_hidden()
    expect(single.get_by_text("Loading pools…", exact=True)).to_be_visible()
    loading_width = single.locator(".single-grid").bounding_box()["width"]
    pending_catalog[0].fulfill(response=pending_catalog[0].fetch())
    single.unroute(catalog_path)
    expect(single.get_by_role("link", name="Group Packs", exact=True)).to_be_visible()
    open_pools = single.locator("#single-pool")
    past_pools = single.locator("#single-past-pool")
    expect(open_pools).to_have_value(managed_pool)
    assert len(catalog_requests) == 1, "Single fetched the market catalog twice during startup"
    assert abs(single.locator(".single-grid").bounding_box()["width"] - loading_width) < 1
    expect(open_pools.locator(f'option[value="{closed_pool}"]')).to_have_count(0)
    expect(past_pools).to_be_hidden()
    single.get_by_text("Pool history and drafts", exact=True).click()
    past_pools.select_option(closed_pool)
    expect(single.locator("#single-overview .badge")).to_have_text("Closed")
    expect(single.locator("#single-orders")).to_be_visible()
    open_pools.select_option(managed_pool)
    purchase = single.get_by_role("button", name="Open pack for 1 USDC")
    expect(purchase).to_be_enabled()
    check_account_binding(single, "**/api/single/action?*", purchase, single.locator("#single-status"), sponsor)
    randomness_delivered = False

    def pending_order(route):
        response = route.fetch()
        snapshot = response.json()
        order = snapshot["orders"][0]
        snapshot.update(head=order["index"], pending=1, ready=randomness_delivered, block=snapshot["block"] + int(randomness_delivered))
        order.update(outcome=0, lot=None, active=False)
        route.fulfill(response=response, json=snapshot)

    detail_path = "**/api/single?*"
    single.route(detail_path, pending_order)
    single.goto(origin + "/single?pool=" + managed_pool)
    expect(single.get_by_text("Waiting for Chainlink VRF", exact=True)).to_be_visible()
    randomness_delivered = True
    expect(single.get_by_text("Randomness received. Allocating basket…", exact=True)).to_be_visible(timeout=10000)
    single.unroute(detail_path)

    def empty_market(route):
        response = route.fetch()
        catalog = response.json()
        catalog["salePoolIds"] = []
        route.fulfill(response=response, json=catalog)

    single.route("**/api/singles?view=market", empty_market)
    single.goto(origin + "/single")
    expect(single.get_by_role("heading", name="No packs on sale")).to_be_visible()
    expect(open_pools).to_be_hidden()
    expect(past_pools).to_be_hidden()
    single.close()
    active = sponsor
    page.locator("#series-name").fill("Browser Series <test>")
    page.locator("#series-create").click()
    expect(page.locator("#status")).to_contain_text("Series created", timeout=15_000)
    series = page.locator("#series-select").input_value()
    if adapter:
        page.locator("#series-adapter").fill(adapter)
    page.locator("#series-cutoff").fill(datetime.fromtimestamp(int(cutoff)).strftime("%Y-%m-%dT%H:%M"))
    expect(page.locator('[data-amount="testAAPL"]')).to_have_value("0.01")
    expect(page.locator("#group-starter-quote")).to_contain_text("Example")
    page.locator("[data-count]").fill("2")
    page.locator('[data-asset="testAAPL"] [data-cost]').fill("40")
    page.locator("#price").fill("1")
    page.locator("#review-draft").click()
    page.locator("#confirm-listing").click()
    expect(page.locator("#status")).to_contain_text("Campaign funded and open", timeout=25_000)
    first = page.url
    page.locator("#series-existing").click()
    page.locator("#series-recipe").click()
    expect(page.locator('[data-amount="testAAPL"]')).to_have_value("0.01")
    page.locator("#price").fill("1.25")
    page.locator("#review-draft").click()
    page.locator("#confirm-listing").click()
    expect(page.locator("#status")).to_contain_text("Campaign funded and open", timeout=25_000)
    assert page.url != first
    active = buyer

    def expanded_catalog(route):
        response = route.fetch()
        catalog = response.json()
        catalog["rounds"].extend({"id": f"0x{i:040x}", "title": f"TickerCrate QA fixture · {i}"}
                                 for i in range(1, 21))
        route.fulfill(response=response, json=catalog)

    page.route("**/api/rounds", expanded_catalog)
    page.goto(origin + "/")
    expect(page.get_by_role("button", name="Group Packs", exact=True)).to_be_visible()
    rounds_picker = page.get_by_role("combobox", name="Round", exact=True)
    expect(rounds_picker.locator('optgroup[label="QA test rounds"] option')).to_have_count(20)
    assert rounds_picker.evaluate("select => select.getBoundingClientRect().height <= 48")
    for width in (320, 390, 1366):
        page.set_viewport_size({"width": width, "height": 900})
        expect(rounds_picker).to_be_in_viewport(ratio=1)
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    page.unroute("**/api/rounds", expanded_catalog)

    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(origin + "/?series=" + series)
    expect(rounds_picker.locator("option")).to_have_count(2)
    expect(page.get_by_role("button", name="Commit 1.25 USDC")).to_be_visible()
    rounds_picker.select_option(label="Browser Series <test> \u00b7 1")
    commit = page.get_by_role("button", name="Commit 1 USDC", exact=True)
    expect(commit).to_be_visible()
    outage = "**/api/round?*"
    page.route(outage, lambda route: route.abort("internetdisconnected"))
    expect(page.locator("#market-freshness")).to_contain_text("last confirmed block", timeout=12_000)
    expect(commit).to_be_disabled()
    page.unroute(outage)
    expect(page.locator("#market-freshness")).to_be_hidden(timeout=12_000)
    expect(commit).to_be_enabled()
    with page.expect_request(lambda request: "/api/prepare?" in request.url) as prepared:
        commit.click()
    assert prepared.value.post_data_json["termsHash"].startswith("0x")
    stage = page.get_by_role("dialog", name="Group Pack", exact=True)
    expect(stage).to_be_visible()
    assert stage.evaluate("element => getComputedStyle(element, '::backdrop').backdropFilter") == "blur(9px)"
    expect(stage.get_by_text("Waiting for more wallets")).to_be_visible()
    stage.get_by_role("button", name="Close").press("Escape")
    expect(stage).to_be_hidden()
    expect(page.locator("#round-card")).to_contain_text("Your commitment is confirmed")
    page.reload()
    expect(page.locator("#round-card")).to_contain_text("Your commitment is confirmed")
    page.locator("#wallet-packs summary").click()
    expect(page.locator("#wallet-pack-list")).to_contain_text("Browser Series <test>")
    expect(page.locator("#wallet-pack-list")).to_contain_text("Paid 1 USDC")
    assert not errors, errors
    context.grant_permissions(["notifications"], origin=origin)
    control = context.new_page()
    session = context.new_cdp_session(control)
    registrations = []
    session.on("ServiceWorker.workerRegistrationUpdated", lambda payload: registrations.extend(payload["registrations"]))
    session.send("ServiceWorker.enable")
    page.evaluate("async () => { await navigator.serviceWorker.register('/push-worker.js'); await navigator.serviceWorker.ready; }")
    for _ in range(20):
        if any(registration["scopeURL"] == origin + "/" for registration in registrations):
            break
        control.wait_for_timeout(100)
    registration_id = next(registration["registrationId"] for registration in registrations if registration["scopeURL"] == origin + "/")
    campaign = page.url.split("round=")[1].split("&")[0]
    page.close()
    session.send("ServiceWorker.deliverPushMessage", {
        "origin": origin, "registrationId": registration_id,
        "data": json.dumps({"kind": "allocation", "round": campaign, "tag": "local-closed-tab"})
    })
    page = context.new_page()
    page.goto(origin + "/?series=" + series)
    page.wait_for_function("async () => (await (await navigator.serviceWorker.ready).getNotifications()).some(n => n.tag === 'local-closed-tab')")
    browser.close()
print("Edge verified account binding, wallet status during market outages, edition and recipe flows, RPC recovery, terms-bound mobile commitment, and simulated closed-tab push.")
