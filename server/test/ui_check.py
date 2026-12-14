"""지휘실 UI 렌더 검증 — 390px / 1280px 헤드리스 크로미움.

사용법:
  pip install playwright && playwright install chromium
  python3 test/ui_check.py            # 서버를 직접 띄워 확인
결과: 콘솔에 측정값, 스크린샷은 downloads/ 에 저장.
"""

import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
SERVER_DIR = HERE.parent
WORKSPACE = SERVER_DIR.parents[2]
SHOTS = Path(os.environ.get("SHOTS_DIR", str(WORKSPACE / "downloads")))
SHOTS.mkdir(parents=True, exist_ok=True)
PORT = 4477
BASE = f"http://127.0.0.1:{PORT}"
TOKEN = "demo-boss-0001"

OVERFLOW_JS = """
() => {
  const w = window.innerWidth;
  const clipped = (el) => {
    let node = el.parentElement;
    while (node && node !== document.body) {
      const ox = getComputedStyle(node).overflowX;
      if (ox === 'auto' || ox === 'scroll' || ox === 'hidden') return true;
      node = node.parentElement;
    }
    return false;
  };
  const offenders = [...document.querySelectorAll('body *')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) return false;
      if (r.right <= w + 1 && r.left >= -1) return false;
      return !clipped(el);
    })
    .slice(0, 8)
    .map((el) => {
      const r = el.getBoundingClientRect();
      return `${el.tagName.toLowerCase()}.${(el.className || '').toString().split(' ').join('.')} right=${Math.round(r.right)} left=${Math.round(r.left)}`;
    });
  return {
    innerWidth: w,
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    offenders,
  };
}
"""


def wait_server(timeout=15):
    started = time.time()
    while time.time() - started < timeout:
        try:
            with urllib.request.urlopen(f"{BASE}/api/room?health=1", timeout=2) as res:
                if res.status == 200:
                    return True
        except Exception:
            time.sleep(0.2)
    return False


def start_server():
    env = dict(os.environ)
    env["PORT"] = str(PORT)
    env["HOST"] = "127.0.0.1"
    env["ROOM_ALLOW_DEMO"] = "true"
    proc = subprocess.Popen(
        ["node", "local.mjs"],
        cwd=str(SERVER_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if not wait_server():
        raise SystemExit("로컬 서버가 뜨지 않았습니다: " + (proc.stderr.read() or ""))
    return proc


def stop_server(proc):
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except Exception:
        proc.kill()


def api(method, payload=None, params=""):
    url = f"{BASE}/api/room{params}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=10) as res:
        return json.loads(res.read().decode("utf-8"))


def seed():
    items = []
    a = api(
        "POST",
        {"text": "@클로드 2026 탁구시장 보고서는 총액 말고 건당 단가로 3장 요약", "kind": "task"},
    )
    items.append(a["item"]["id"])
    b = api("POST", {"text": "@피클 대구 출장 준비물·동선 체크리스트 정리", "kind": "task"})
    items.append(b["item"]["id"])
    c = api(
        "POST",
        {
            "text": "@뮤즈 doen SPORT 봄 시즌 티셔츠 목업 2안",
            "kind": "task",
            "evidence": [{"label": "downloads/doen_봄_목업.png", "url": "downloads/doen_봄_목업.png"}],
        },
    )
    items.append(c["item"]["id"])
    d = api(
        "POST",
        {
            "text": "@GPT 세무사 잡페어 안내 문구 초안 — 번역투 빼고",
            "kind": "task",
            "evidence": [{"label": "스티비 발송 리포트", "url": "https://example.com/report"}],
        },
    )
    items.append(d["item"]["id"])
    e = api("POST", {"text": "@모두 금요일 18시까지 의견 주세요", "kind": "task"})
    items.append(e["item"]["id"])

    api("PATCH", {"id": items[1], "status": "doing"}, "")
    api("PATCH", {"id": items[2], "status": "review"}, "")
    api("PATCH", {"id": items[3], "status": "done"}, "")


def main():
    results = {"checks": [], "errors": [], "shots": []}
    server = start_server()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            for width, height, tag in ((390, 844, "모바일_390"), (1280, 900, "PC_1280")):
                page = browser.new_page(viewport={"width": width, "height": height})
                console_errors = []
                page.on("pageerror", lambda err: console_errors.append("pageerror: " + str(err)))
                page.on(
                    "console",
                    lambda msg: console_errors.append(msg.text)
                    if msg.type == "error" and "Failed to load resource" not in msg.text
                    else None,
                )
                page.goto(BASE, wait_until="networkidle")
                results["checks"].append(("로그인 화면 표시", page.locator("#login").is_visible()))
                results["checks"].append(("로그인 전 콘솔 숨김", page.locator("#console").is_hidden()))

                page.fill("#tokenInput", TOKEN)
                page.click("#loginForm button[type=submit]")
                page.wait_for_selector("#compose", state="visible", timeout=8000)

                # 첫 지시: 긴 단어 + 긴 링크 증빙 (넘침 스트레스), 멘션은 버튼으로 삽입
                long_word = "A" * 110
                marker = f"{tag} 탁구장 DB 정리"
                page.fill("#textInput", f"{long_word} {marker}")
                page.click("[data-mention='@피클']")
                results["checks"].append(("멘션 버튼이 본문에 @피클 삽입", "@피클" in page.input_value("#textInput")))
                page.click("details.more summary")
                page.fill("#evidence", "https://example.com/" + "very-long-path-" * 6)
                page.click("#sendBtn")

                card = page.locator(".task", has_text=marker).first
                card.wait_for(state="visible", timeout=8000)
                results["checks"].append(("지시 전송 후 카드 표시", card.is_visible()))

                rects = page.evaluate(
                    """() => {
                      const card = [...document.querySelectorAll('.task')].find((el) => el.innerText.includes('탁구장 DB 정리'));
                      const chip = card.querySelector('.evidence');
                      const c = card.getBoundingClientRect();
                      const r = chip.getBoundingClientRect();
                      return { cardRight: c.right, chipRight: r.right, chipWidth: r.width, cardWidth: c.width };
                    }"""
                )
                results["checks"].append(
                    (f"{width}px 증빙 칩이 카드 안에 들어옴", rects["chipRight"] <= rects["cardRight"] + 1)
                )
                results["metrics_evidence_" + tag] = rects

                # 상태 변경 (해당 카드)
                card.locator("select.status-select").select_option("doing")
                page.wait_for_function(
                    "(text) => [...document.querySelectorAll('.task')].some((el) => el.innerText.includes(text) && el.dataset.status === 'doing')",
                    arg=marker,
                    timeout=8000,
                )
                results["checks"].append(("상태 변경(대기→진행중)", "진행중" in card.inner_text()))

                # 민감정보 차단 안내 (토스트 문구가 바뀔 때까지 대기)
                page.fill("#textInput", "고객 900101-1234567 상담 건")
                page.click("#sendBtn")
                page.wait_for_function(
                    "() => { const t = document.getElementById('toast'); return t && !t.hidden && t.innerText.includes('막았습니다'); }",
                    timeout=8000,
                )
                toast_text = page.locator("#toast").inner_text()
                results["checks"].append(("주민번호 전송 차단 안내", "막았습니다" in toast_text))
                results["checks"].append(("차단 문구에 원문 없음", "900101-1234567" not in toast_text))
                page.fill("#textInput", "")

                page.evaluate("() => { const t = document.getElementById('toast'); if (t) t.hidden = true; }")
                page.wait_for_timeout(400)
                metrics = page.evaluate(OVERFLOW_JS)
                results["checks"].append(
                    (f"{width}px 가로 넘침 0", metrics["scrollWidth"] <= width + 1 and not metrics["offenders"])
                )
                results["metrics_" + tag] = metrics

                results["checks"].append((f"{width}px 콘솔 에러 0", len(console_errors) == 0))
                if console_errors:
                    results["errors"].extend(console_errors)
                page.close()
            browser.close()
    finally:
        stop_server(server)

    # ── 실제 업무 예시로 채운 화면 캡처 (검증용 스트레스 문구 대신) ──
    server = start_server()
    try:
        seed()
        with sync_playwright() as p:
            browser = p.chromium.launch()
            for width, height, tag in ((390, 844, "모바일_390"), (1280, 900, "PC_1280")):
                page = browser.new_page(viewport={"width": width, "height": height})
                page.goto(BASE, wait_until="networkidle")
                page.fill("#tokenInput", TOKEN)
                page.click("#loginForm button[type=submit]")
                page.wait_for_selector(".task", timeout=8000)
                page.click(".brand-text h1")
                page.wait_for_timeout(300)
                shot = SHOTS / f"AI통합지휘실_화면_{tag}.png"
                page.screenshot(path=str(shot), full_page=True)
                results["shots"].append(str(shot))
                page.close()

            page = browser.new_page(viewport={"width": 390, "height": 844})
            page.goto(BASE, wait_until="networkidle")
            login_shot = SHOTS / "AI통합지휘실_화면_로그인_390.png"
            page.screenshot(path=str(login_shot))
            results["shots"].append(str(login_shot))
            browser.close()
    finally:
        stop_server(server)

    print(json.dumps(results, ensure_ascii=False, indent=2))
    ok = all(passed for _, passed in results["checks"])
    print("\nRESULT:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
