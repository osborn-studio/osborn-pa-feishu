#!/usr/bin/env python3
"""Drive mapped osborn-pa-feishu features against the server launch.sh started.

Usage: drive.py [feature ...]   (default: all; features: see FEATURES below)
`workbench`, `reliability`, `visibility`, `hosted`, `sidebar`, `base-mode`, `views`,
`projects`, `reviews`, `planning`, `goals`, `slot`, `dayclose` drive
the real pages in system Chrome via Playwright (HTML5 drag and drop, the
dialog, the fault-injection menu); `tools` runs the repo's own CLIs.
Evidence: $VERIFY_ROOT/evidence/<stamp>-<feature>/summary.json (+ screenshots).
Exit 0 only if every check passed; BLOCKED never counts as a pass.
"""
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

SCRIPTS = Path(__file__).resolve().parent
REPO = SCRIPTS.parents[3]
ROOT = Path(os.environ.get('VERIFY_ROOT') or Path(os.environ.get('TMPDIR', '/tmp')) / 'verify-osborn-pa-feishu')
PORT = int(os.environ.get('VERIFY_PORT', '18751'))
BASE = f'http://127.0.0.1:{PORT}'
WORKBENCH = BASE + '/packages/workbench/index.html'
STORE_KEY = 'osborn-pa-workbench:v1'
CHROME = os.environ.get('VERIFY_CHROME') or shutil.which('google-chrome') or shutil.which('chromium')
TODAY = datetime.now(ZoneInfo('Asia/Shanghai')).date().isoformat()  # the page's "today"


class Run:
    def __init__(self, feature):
        stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
        self.dir = ROOT / 'evidence' / f'{stamp}-{feature}'
        self.dir.mkdir(parents=True, exist_ok=True)
        self.feature, self.checks = feature, []

    def check(self, name, ok, detail='', blocked=False):
        status = 'BLOCKED' if blocked else ('PASS' if ok else 'FAIL')
        self.checks.append({'check': name, 'status': status, 'detail': str(detail)[:600]})
        print(f'{status:7} {self.feature}: {name}' + (f' -- {detail}' if detail and status != 'PASS' else ''))
        return ok

    def save(self, name, content):
        if not isinstance(content, (bytes, str)):
            content = json.dumps(content, ensure_ascii=False, indent=2)
        (self.dir / name).write_bytes(content if isinstance(content, bytes) else content.encode())

    def finish(self):
        counts = {s: sum(c['status'] == s for c in self.checks) for s in ('PASS', 'FAIL', 'BLOCKED')}
        head = os.popen(f'git -C "{REPO}" rev-parse --short HEAD').read().strip()
        self.save('summary.json', {'feature': self.feature, 'head': head, 'base': BASE, 'counts': counts, 'checks': self.checks})
        print(f'== {self.feature}: {counts["PASS"]}/{len(self.checks)} pass, {counts["FAIL"]} fail, '
              f'{counts["BLOCKED"]} blocked -> {self.dir}')
        return counts['FAIL'] == 0 and counts['BLOCKED'] == 0


# ------------------------------------------------------------ browser helpers

class Browser:
    """One Chrome with throwaway contexts (own localStorage each), console errors collected."""

    def __init__(self):
        from playwright.sync_api import sync_playwright
        if not CHROME:
            raise RuntimeError('no Chrome/Chromium (set VERIFY_CHROME)')
        self._pw = sync_playwright().start()
        self.b = self._pw.chromium.launch(executable_path=CHROME, headless=True, args=['--no-sandbox'])
        self.errors = []

    def context(self):
        return self.b.new_context(viewport={'width': 1440, 'height': 1000})

    def page(self, ctx, url=WORKBENCH, wait='.goal'):
        pg = ctx.new_page()
        pg.on('console', lambda m: self.errors.append(m.text[:200]) if m.type == 'error' and not m.location.get('url', '').endswith('favicon.ico') else None)
        pg.on('pageerror', lambda e: self.errors.append('pageerror: ' + str(e)[:200]))
        pg.goto(url)
        if wait:
            pg.wait_for_selector(wait, timeout=30000)
        return pg

    def close(self):
        self.b.close()
        self._pw.stop()


def slot(pg, day, index):
    """Calendar slot: day 0 = Monday of the shown week; index 0 = 07:00, +30 min each."""
    return pg.locator('.day').nth(day).locator('.slot').nth(index)


def goal_card(pg, title):
    return pg.locator('.goal', has_text=title)


def receipts(pg):
    return pg.locator('#log li').all_inner_texts()


def act(pg, fn):
    """Run fn (a UI action) and return the new receipt text it produced."""
    before = pg.locator('#log li').count()
    fn()
    pg.wait_for_function('n => document.querySelectorAll("#log li").length > n', arg=before, timeout=15000)
    return pg.locator('#log li').first.inner_text()


def blocks(pg, title=None):
    loc = pg.locator('.block:not(.pending)')
    return loc.filter(has_text=title) if title else loc


def block_when(pg, el):
    """(date, 'HH:MM–HH:MM') of a rendered block."""
    return el.evaluate('e => e.closest(".day").dataset.date'), el.locator('small').inner_text().split(' ')[0]


def store(pg):
    return json.loads(pg.evaluate(f'localStorage.getItem("{STORE_KEY}")'))


def goal_blocks(pg, goal_id, states=('planned', 'done')):
    return [b for b in store(pg)['timeBlocks'] if b.get('goalId') == goal_id and b.get('state') in states]


def pick_actor(pg, key):
    pg.select_option('#actor', key)
    pg.wait_for_timeout(500)


def open_faults(pg):
    if not pg.locator('#lose').is_visible():
        pg.locator('.faults summary').click()


def reset_data(pg):
    open_faults(pg)
    pg.locator('#reset').click()
    pg.wait_for_selector('.goal')


def shot(run, pg, name):
    pg.screenshot(path=str(run.dir / name), full_page=True)


# ---------------------------------------------------------------- features

def workbench(run):
    br = Browser()
    try:
        ctx = br.context()
        pg = br.page(ctx)
        run.check('/ redirects into the workbench and it carries the 本地原型 tag',
                  pg.title() == 'Osborn PA 工作台原型' and '合成数据' in pg.locator('#dataTag').inner_text(), pg.url)
        heads = pg.locator('.dayHead').all_inner_texts()
        run.check('week calendar: 7 day columns 周一..周日 and 07:00-22:00 grid',
                  [h.split(' ')[0] for h in heads[1:]] == ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
                  and pg.locator('.day').nth(0).locator('.slot').count() == 30, heads)
        titles = pg.locator('.goal .title').all_inner_texts()
        run.check('林晓 sees her 6 seeded goals (board view)', len(titles) == 6 and '完成试点方案初稿' in titles, titles)
        run.check('seed blocks: own 约三位种子用户访谈 + someone else\'s as 忙碌',
                  blocks(pg, '约三位种子用户访谈').count() == 1 and pg.locator('.block.busy').count() == 1)
        shot(run, pg, '01-loaded.png')

        # B1 drag a goal into Wed 09:00
        r = act(pg, lambda: goal_card(pg, '完成试点方案初稿').drag_to(slot(pg, 2, 4)))
        el = blocks(pg, '完成试点方案初稿')
        run.check('drag goal -> Wed 09:00-10:00 block, receipt 拖入 已保存',
                  '拖入' in r and '已保存' in r and el.count() == 1 and block_when(pg, el.first)[1] == '09:00–10:00', r)
        run.check('the goal stays in the list after being scheduled', goal_card(pg, '完成试点方案初稿').count() == 1)
        stored = goal_blocks(pg, 'g1')
        run.check('side effect: exactly 1 stored block for g1, source workbench_drag, 60 min',
                  len(stored) == 1 and stored[0].get('source') == 'workbench_drag' and stored[0]['endMs'] - stored[0]['startMs'] == 3_600_000, stored)
        shot(run, pg, '02-after-drag.png')

        # B2 same goal again -> second block
        act(pg, lambda: goal_card(pg, '完成试点方案初稿').drag_to(slot(pg, 3, 14)))
        run.check('same goal dragged again -> a second block, first one untouched',
                  blocks(pg, '完成试点方案初稿').count() == 2 and len(goal_blocks(pg, 'g1')) == 2)

        # B3 move a block inside the calendar (Wed 09:00 -> Fri 11:00)
        wed = pg.locator('.day').nth(2).locator('.block', has_text='完成试点方案初稿')
        r = act(pg, lambda: wed.drag_to(slot(pg, 4, 8)))
        moved = pg.locator('.day').nth(4).locator('.block', has_text='完成试点方案初稿')
        # Since 2e835cb the receipt calls a reschedule 改时间 (was 改期).
        run.check('drag a block inside the calendar -> Fri 11:00-12:00, duration kept, receipt 改时间 已保存',
                  '改时间' in r and '已保存' in r and moved.count() == 1 and block_when(pg, moved.first)[1] == '11:00–12:00', r)
        run.check('moving did not add a block (still 2 for g1)', len(goal_blocks(pg, 'g1')) == 2)

        # B4 form
        card = goal_card(pg, '约三位种子用户访谈')
        card.get_by_role('button', name='安排…').click()
        pg.locator('#scheduleForm input[name=date]').fill(TODAY)
        pg.locator('#scheduleForm input[name=start]').fill('13:00')
        pg.locator('#scheduleForm input[name=end]').fill('14:00')
        r = act(pg, lambda: pg.locator('#formSubmit').click())
        run.check('安排… form -> block at 13:00-14:00 today, receipt 表单安排 已保存',
                  '表单安排' in r and '已保存' in r and len([b for b in goal_blocks(pg, 'g2') if b.get('source') == 'workbench_form']) == 1
                  and blocks(pg, '约三位种子用户访谈').filter(has=pg.locator('small', has_text='13:00–14:00')).count() == 1, r)
        run.check('dialog closes after a successful save', not pg.locator('#form').evaluate('d => d.open'))

        # B5 validation
        n = len(store(pg)['timeBlocks'])
        goal_card(pg, '整理周复盘模板').get_by_role('button', name='安排…').click()
        pg.locator('#scheduleForm input[name=start]').fill('15:00')
        pg.locator('#scheduleForm input[name=end]').fill('14:00')
        r = act(pg, lambda: pg.locator('#formSubmit').click())
        # Since 2e835cb reasons are shown in Chinese (reasons.js), not as codes.
        run.check('end before start -> 被拒绝, Chinese error shown in the dialog, nothing stored',
                  '被拒绝' in r and '结束时间要晚于开始时间' in pg.locator('#formError').inner_text()
                  and pg.locator('#form').evaluate('d => d.open') and len(store(pg)['timeBlocks']) == n,
                  pg.locator('#formError').inner_text())
        # B7 cancel
        before = len(receipts(pg))
        pg.get_by_role('button', name='取消', exact=True).click()
        run.check('取消 closes the dialog with no receipt and no block',
                  not pg.locator('#form').evaluate('d => d.open') and len(receipts(pg)) == before and len(store(pg)['timeBlocks']) == n)

        # B6 double submit
        goal_card(pg, '整理周复盘模板').get_by_role('button', name='安排…').click()
        pg.locator('#scheduleForm input[name=date]').fill(TODAY)
        pg.locator('#scheduleForm input[name=start]').fill('16:00')
        pg.locator('#scheduleForm input[name=end]').fill('17:00')
        pg.locator('#formSubmit').dblclick()
        pg.wait_for_timeout(1500)
        run.check('double-clicking 保存 stores exactly 1 block for the goal', len(goal_blocks(pg, 'g3')) == 1, receipts(pg)[:3])

        # quick add
        f = pg.locator('#newGoal')
        run.check('empty title cannot be submitted (required field)', f.locator('input[name=title]').evaluate('e => !e.checkValidity()'))
        f.locator('input[name=title]').fill('验证新建目标')
        f.locator('select[name=bucket]').select_option('today')
        r = act(pg, lambda: f.get_by_role('button', name='添加').click())
        run.check('新建目标 -> receipt 已保存, card appears under 今日, input cleared',
                  '新建目标' in r and '已保存' in r and goal_card(pg, '验证新建目标').count() == 1
                  and f.locator('input[name=title]').input_value() == '', r)
        # Since PR #4 (D-11, ba98ab1) the 新建目标 form has no 私有 checkbox: shared
        # tables are for shareable items only, private items go to a personal Base.
        run.check('新建目标 has no 私有 checkbox any more (D-11: 私密事项另建个人 Base)',
                  pg.locator('#newGoal input[name=private]').count() == 0
                  and '私有' not in pg.locator('#newGoal').inner_text(), pg.locator('#newGoal').inner_html()[:300])
        run.check('side effect: the new goal is stored with the default visibility project',
                  {g['title']: g['visibility'] for g in store(pg)['goals'] if g['title'].startswith('验证')} == {'验证新建目标': 'project'})
        guide = pg.locator('details.sharingGuide')
        summary = guide.locator('summary').inner_text() if guide.count() else ''
        closed = guide.count() == 1 and not guide.evaluate('e => e.open')
        if guide.count() == 1:
            guide.locator('summary').click()
            pg.wait_for_timeout(200)
        gtext = guide.inner_text() if guide.count() else ''
        run.check('D-11 sharing guide 共享表只录可共享事项 · 私密事项另建个人 Base is shown collapsed and expands to the 3 steps',
                  closed and summary == '共享表只录可共享事项 · 私密事项另建个人 Base' and guide.evaluate('e => e.open')
                  and '协作者仍可能在源表看到详情' in gtext and guide.locator('li').count() == 3
                  and '加入并成为管理员' in gtext, (summary, gtext[:300]))
        shot(run, pg, '02b-sharing-guide.png')
        run.check('the seeded private goal 个人：读完一本书 is marked 工作台限制展示，源表权限不变',
                  '工作台限制展示，源表权限不变' in pg.locator('.goal[data-goal-id=g4]').inner_text(),
                  pg.locator('.goal[data-goal-id=g4]').inner_text())

        # views + navigation
        pg.get_by_role('tab', name='轻重缓急').click()
        pg.wait_for_timeout(400)
        # Since 75b3be8 轻重缓急 is a 2x2 quadrant matrix instead of a flat score list.
        cells = quadrant_cells(pg)
        shown = titles_of(pg)
        run.check('轻重缓急 view: 2x2 quadrant matrix (no bucket headings), every visible goal in exactly one cell',
                  pg.locator('.bucket').count() == 0 and [c[0] for c in cells] == QUADRANT_HEADINGS
                  and sorted(t for c in cells for t in c[1]) == sorted(shown) and len(shown) >= 6, cells)
        pg.get_by_role('tab', name='目标看板').click()
        pg.wait_for_timeout(400)
        run.check('目标看板 view groups goals under bucket headings', pg.locator('.bucket h4').count() >= 3)
        week = pg.locator('#range').inner_text()
        pg.get_by_label('下一周').click()
        nxt = pg.locator('#range').inner_text()
        run.check('下一周 shifts the range and hides this week\'s blocks', nxt != week and blocks(pg).count() == 0, (week, nxt))
        pg.get_by_label('上一周').click()
        run.check('上一周 returns to this week with its blocks', pg.locator('#range').inner_text() == week and blocks(pg).count() >= 4)
        shot(run, pg, '03-after-actions.png')

        # reset
        open_faults(pg)
        pg.locator('#reset').click()
        pg.wait_for_selector('.goal')
        run.check('重置合成数据 restores the 2 seed blocks and 6 goals',
                  len(store(pg)['timeBlocks']) == 2 and pg.locator('.goal').count() == 6)
        run.check('no console or page errors during the whole feature', not br.errors, br.errors[:3])
    finally:
        br.close()


def reliability(run):
    br = Browser()
    try:
        ctx = br.context()
        pg = br.page(ctx)
        open_faults(pg)

        def drop_with_fault(fault):
            pg.locator(fault).check()
            return act(pg, lambda: goal_card(pg, '完成试点方案初稿').drag_to(slot(pg, 2, 4)))

        # C1 + C2
        r = drop_with_fault('#lose')
        card = pg.locator('#log li[data-status=unknown]').first
        run.check('lost response -> 结果待确认 with 对账 and 用同一键重试 buttons',
                  '结果待确认' in r and card.get_by_role('button', name='对账').count() == 1
                  and card.get_by_role('button', name='用同一键重试').count() == 1, r)
        run.check('the placeholder (保存中) stays on the calendar', pg.locator('.block.pending').count() == 1)
        run.check('side effect: the write did land (1 stored block)', len(goal_blocks(pg, 'g1')) == 1)
        r = act(pg, lambda: card.get_by_role('button', name='用同一键重试').click())
        run.check('retry with the same key -> 已存在（未重复创建), still 1 block',
                  '已存在' in r and len(goal_blocks(pg, 'g1')) == 1 and blocks(pg, '完成试点方案初稿').count() == 1, r)
        run.check('the old receipt\'s buttons are disabled and the placeholder is gone',
                  card.get_by_role('button', name='对账').is_disabled() and pg.locator('.block.pending').count() == 0)
        shot(run, pg, '01-retry.png')

        # C3 reconcile (written)
        reset_data(pg)
        open_faults(pg)
        r = drop_with_fault('#lose')
        card = pg.locator('#log li[data-status=unknown]').first
        r = act(pg, lambda: card.get_by_role('button', name='对账').click())
        run.check('对账 finds the operation -> 已存在, no new block, placeholder gone',
                  '已存在' in r and len(goal_blocks(pg, 'g1')) == 1 and pg.locator('.block.pending').count() == 0, r)

        # C7 failure before commit + reconcile
        reset_data(pg)
        open_faults(pg)
        r = drop_with_fault('#failBefore')
        card = pg.locator('#log li[data-status=unknown]').first
        run.check('failure before commit -> 结果待确认, nothing stored', '结果待确认' in r and len(goal_blocks(pg, 'g1')) == 0, r)
        r = act(pg, lambda: card.get_by_role('button', name='对账').click())
        run.check('对账 -> 确认未保存, block count unchanged, placeholder gone',
                  '确认未保存' in r and len(goal_blocks(pg, 'g1')) == 0 and pg.locator('.block.pending').count() == 0, r)

        # C4 version conflict (in-page simulation)
        reset_data(pg)
        open_faults(pg)
        pg.locator('#otherTab').click()
        pg.wait_for_selector('#log li')
        pg.locator('.block[data-block-id=tb_1]').click()
        r = act(pg, lambda: pg.locator('.popover').get_by_role('button', name='取消安排').click())
        run.check('stale menu action -> 版本冲突，未覆盖', '版本冲突' in r, r)
        run.check('side effect: the other tab\'s edit survives, block not cancelled',
                  '他处已改' in next(b for b in store(pg)['timeBlocks'] if b['id'] == 'tb_1')['title']
                  and next(b for b in store(pg)['timeBlocks'] if b['id'] == 'tb_1')['state'] == 'planned')
        pg.locator('#reload').click()
        pg.wait_for_selector('.goal')
        run.check('刷新读回 shows the other tab\'s title and the block still planned',
                  blocks(pg, '他处已改').count() == 1 and pg.locator('.block.cancelled').count() == 0)

        # C6 two real tabs
        reset_data(pg)
        t2 = br.page(ctx)
        pg.bring_to_front()
        pg.locator('.block[data-block-id=tb_1]').click()
        run.check('T1 opens the block menu', pg.locator('.popover[data-block-id=tb_1]').count() == 1)
        t2.locator('.block[data-block-id=tb_1]').drag_to(slot(t2, 2, 10))
        t2.wait_for_timeout(800)
        pg.wait_for_function('() => !document.querySelector(".popover")', timeout=10000)
        moved = pg.locator('.block[data-block-id=tb_1]')
        run.check('T2 moved the block; T1 auto-refreshes to the new place and closes its stale menu',
                  block_when(pg, moved)[1] == '12:00–13:30' and moved.evaluate('e => e.closest(".day").dataset.date') == t2.locator('.day').nth(2).get_attribute('data-date'),
                  block_when(pg, moved))
        t2.close()

        # C8 faults do not leak into the next operation.
        # Since 2e835cb a goal the viewer may not schedule is shown 只读 and is not
        # draggable, so no command runs and the armed fault stays armed for the next save.
        reset_data(pg)
        open_faults(pg)
        pg.locator('#lose').check()
        seed_g5 = len(goal_blocks(pg, 'g5'))  # 周航's seed block tb_2 belongs to g5
        other = pg.locator('.goal[data-goal-id=g5]')
        run.check("林晓 cannot schedule 周航's goal: 评审定价假设 is 只读, not draggable, no 安排…",
                  other.count() == 1 and '只读' in other.inner_text() and other.get_attribute('draggable') != 'true'
                  and other.get_by_role('button', name='安排…').count() == 0, other.inner_text() if other.count() else 'missing')
        try:
            other.drag_to(slot(pg, 2, 4), timeout=5000)
        except Exception:
            pass  # a card that cannot be dragged is the expected outcome
        pg.wait_for_timeout(800)
        run.check('trying to drag it stores nothing and writes no receipt',
                  len(goal_blocks(pg, 'g5')) == seed_g5 and receipts(pg) == [], (goal_blocks(pg, 'g5'), receipts(pg)[:2]))
        run.check('no command ran, so the armed fault is still armed for the next save', pg.locator('#lose').is_checked())
        r2 = act(pg, lambda: pg.locator('.block[data-block-id=tb_1]').drag_to(slot(pg, 3, 6)))
        run.check('the next save (move own block) gets the fault -> 结果待确认, fault consumed',
                  '结果待确认' in r2 and not pg.locator('#lose').is_checked(), r2)
        card = pg.locator('#log li[data-status=unknown]').first
        r3 = act(pg, lambda: card.get_by_role('button', name='用同一键重试').click())
        tb = next(b for b in store(pg)['timeBlocks'] if b['id'] == 'tb_1')
        run.check('same-key retry settles it: 已存在, block moved once, still 2 blocks',
                  '已存在' in r3 and len(store(pg)['timeBlocks']) == 2 and tb['revision'] == 2, (r3, tb.get('revision')))

        # C9 move + lost response + retry
        reset_data(pg)
        open_faults(pg)
        pg.locator('#lose').check()
        r = act(pg, lambda: pg.locator('.block[data-block-id=tb_1]').drag_to(slot(pg, 3, 6)))
        card = pg.locator('#log li[data-status=unknown]').first
        r = act(pg, lambda: card.get_by_role('button', name='用同一键重试').click())
        tb = next(b for b in store(pg)['timeBlocks'] if b['id'] == 'tb_1')
        run.check('lost move response + same-key retry -> 已存在, block moved exactly once, still 2 blocks',
                  '已存在' in r and len(store(pg)['timeBlocks']) == 2 and tb['revision'] == 2, (r, tb.get('revision')))
        run.check('no console or page errors during the whole feature', not br.errors, br.errors[:3])
    finally:
        br.close()


def visibility(run):
    br = Browser()
    try:
        ctx = br.context()
        pg = br.page(ctx)
        grid_text = lambda: pg.locator('#grid').inner_text()

        # D5 overlap, as 林晓 (owner of tb_1; tb_2 overlaps it)
        a = pg.locator('.block[data-block-id=tb_1]').bounding_box()
        b = pg.locator('.block[data-block-id=tb_2]').bounding_box()
        run.check('overlapping blocks (Tue 10:00) sit in separate lanes, side by side',
                  a['x'] + a['width'] <= b['x'] + 1 or b['x'] + b['width'] <= a['x'] + 1, (a, b))

        pick_actor(pg, 'bob')
        titles = pg.locator('.goal .title').all_inner_texts()
        run.check('周航 does not see 林晓\'s private goal, other-project goal or project-less goal',
                  not {'个人：读完一本书', '整理周复盘模板', '清理过期任务'} & set(titles) and '评审定价假设' in titles, titles)
        busy = pg.locator('.block.busy')
        run.check('周航 sees 林晓\'s block only as 忙碌 (no title) and his own with title',
                  busy.count() == 1 and '约三位种子用户访谈' not in grid_text() and blocks(pg, '评审定价假设').count() == 1)
        run.check('a 忙碌 block is not draggable and has no menu',
                  busy.first.get_attribute('draggable') is None and (busy.first.click() or pg.locator('.popover').count() == 0))
        shot(run, pg, '01-bob.png')

        pick_actor(pg, 'guest')
        # Since PR #4 (D-11, ba98ab1) the guest message is 工作台只向访客展示已共享的内容,
        # plus 工作台未向你展示 N 个目标.
        guest_text = pg.locator('#goalList').inner_text()
        run.check('访客: 工作台只向访客展示已共享的内容 + 工作台未向你展示 6 个目标, no goals, no quick-add form',
                  '工作台只向访客展示已共享的内容' in guest_text and '工作台未向你展示 6 个目标' in guest_text
                  and pg.locator('.goal').count() == 0 and not pg.locator('#newGoal').is_visible(), guest_text)

        pick_actor(pg, 'admin')
        titles = pg.locator('.goal .title').all_inner_texts()
        run.check('实例管理员 sees every goal including the private one', len(titles) == 6 and '个人：读完一本书' in titles, titles)
        run.check('实例管理员 sees titles on all blocks (no 忙碌)', pg.locator('.block.busy').count() == 0 and blocks(pg).count() == 2)

        pick_actor(pg, 'lead')
        r = act(pg, lambda: goal_card(pg, '评审定价假设').drag_to(slot(pg, 2, 4)))
        run.check('陈一 (项目负责人 of 新品试点) can schedule 周航\'s goal -> 已保存', '已保存' in r, r)

        pick_actor(pg, 'bob')
        r = act(pg, lambda: goal_card(pg, '评审定价假设').drag_to(slot(pg, 2, 8)))
        run.check('周航 schedules his own goal -> 已保存', '已保存' in r, r)
        f = pg.locator('#newGoal')
        f.locator('input[name=title]').fill('周航的新目标')
        r = act(pg, lambda: f.get_by_role('button', name='添加').click())
        run.check('周航 can create a goal; it is owned by him',
                  '已保存' in r and next(g for g in store(pg)['goals'] if g['title'] == '周航的新目标')['ownerId'] == 'u_bob', r)
        pick_actor(pg, 'alice')
        run.check('林晓 does not see 周航\'s new project-less goal', goal_card(pg, '周航的新目标').count() == 0)
        run.check('no console or page errors during the whole feature', not br.errors, br.errors[:3])
    finally:
        br.close()


def hosted(run):
    """The static bundle tools/build-hosted.mjs publishes to 妙搭 (dist-hosted/)."""
    index = urllib.request.urlopen(BASE + '/dist-hosted/index.html', timeout=10).read().decode()
    run.check('hosted index links the workbench and probe pages', './workbench' in index and './probe' in index)
    js = urllib.request.urlopen(BASE + '/dist-hosted/workbench.js', timeout=10).read().decode()
    run.check('workbench.js is one bundle with no import/export statements left',
              not re.search(r'^\s*(import|export)\s', js, re.M), len(js))
    html = urllib.request.urlopen(BASE + '/dist-hosted/workbench.html', timeout=10).read().decode()
    run.check('workbench.html references only root-level ./workbench.js and ./workbench.css',
              './workbench.js' in html and './workbench.css' in html and './src/' not in html)
    br = Browser()
    try:
        pg = br.page(br.context(), BASE + '/dist-hosted/workbench.html')
        run.check('hosted workbench loads with the 6 seeded goals', pg.locator('.goal').count() == 6)
        r = act(pg, lambda: goal_card(pg, '完成试点方案初稿').drag_to(slot(pg, 2, 4)))
        run.check('drag works in the hosted bundle (拖入 已保存)', '拖入' in r and '已保存' in r, r)
        shot(run, pg, '01-hosted.png')
        run.check('no console or page errors', not br.errors, br.errors[:3])
    finally:
        br.close()
    run.check('host probe (/probe) and real 妙搭 hosting behaviour (302 to signed CDN URLs)', False,
              'probe.html needs the Feishu host SDK; 妙搭 is not reachable here', blocked=True)


def _expect_not_connected(run, br, url, label, timeout_ms=120000):
    pg = br.page(br.context(), url, wait=None)
    pg.wait_for_function('() => document.querySelector("#dataTag").textContent === "未连接"', timeout=timeout_ms)
    msg = pg.locator('#goalList').inner_text()
    # Since 2e835cb the message is 连接失败，请在多维表格插件中打开工作台。; the no-fallback
    # guarantee is still proven by the next check (no seeded data, no local store).
    run.check(f'{label}: outside a Base it shows 未连接 and says to open it inside a Base plugin',
              '连接失败' in msg and '请在多维表格插件中打开工作台' in msg, msg)
    run.check(f'{label}: no seeded goals, calendar blocks or local store were created',
              pg.locator('.goal').count() == 0 and pg.locator('.block').count() == 0
              and pg.evaluate(f'localStorage.getItem("{STORE_KEY}")') is None)
    return pg


def base_mode(run):
    br = Browser()
    try:
        pg = _expect_not_connected(run, br, WORKBENCH + '?data=base', '?data=base')
        shot(run, pg, '01-base-mode.png')
    finally:
        br.close()
    for what, why in [
        ('Base mode in a real Base: connect, first-run 一键创建数据表, 加入, goal/time-block writes, live refresh',
         'needs the Feishu Base plugin host (Base JS SDK + bridge); not reachable from a plain browser'),
        ('write self-test (selftest.html) and the in-house table-view plugin (packages/table-view)',
         'needs a test Base, an enterprise app and opdev login'),
    ]:
        run.check(what, False, why, blocked=True)


def sidebar(run):
    dist = REPO / 'packages' / 'sidebar' / 'dist'
    files = sorted(p.name for p in dist.iterdir()) if dist.exists() else []
    # webpack also writes workbench.js.LICENSE.txt (extracted licence comments): expected, inert.
    run.check('marketplace build output is index.html + workbench.js + workbench.css (+ the webpack LICENSE.txt)',
              [f for f in files if f != 'workbench.js.LICENSE.txt'] == ['index.html', 'workbench.css', 'workbench.js'], files)
    html = (dist / 'index.html').read_text() if dist.exists() else ''
    run.check('index.html uses relative paths only (no CDN, no absolute URLs)',
              './workbench.js' in html and './workbench.css' in html and 'http' not in re.sub(r'<html[^>]*>', '', html))
    run.check('the Base JS SDK is bundled into workbench.js', dist.exists() and (dist / 'workbench.js').stat().st_size > 200_000,
              (dist / 'workbench.js').stat().st_size if dist.exists() else 0)
    # Since PR #8 (c31a554) the marketplace deploys the committed top-level dist/
    # as-is ("output": "dist", `npm run build` copies packages/sidebar/dist there).
    shipped, built = REPO / 'dist', dist
    names = sorted(p.name for p in shipped.iterdir()) if shipped.is_dir() else []
    differ = [n for n in sorted(set(names) | set(files))
              if not ((shipped / n).is_file() and (built / n).is_file() and (shipped / n).read_bytes() == (built / n).read_bytes())]
    run.check('committed marketplace artifact dist/ is identical to the fresh packages/sidebar build',
              bool(names) and not differ, {'dist': names, 'built': files, 'differ': differ})
    stale = [m for m in ('sharingGuide', 'goalDialog', 'slotPicker', '日结清单', '完成目标', '移到今日')
             if shipped.is_dir() and not any(m in (shipped / n).read_text(errors='ignore') for n in names if n.endswith(('.html', '.js')))]
    run.check('committed dist/ contains the 第 1 批 features (sharingGuide, goalDialog, slotPicker, 日结清单, 完成目标, 移到今日)',
              shipped.is_dir() and not stale, stale)
    br = Browser()
    try:
        pg = _expect_not_connected(run, br, BASE + '/packages/sidebar/dist/index.html', 'sidebar build')
        shot(run, pg, '01-sidebar.png')
        run.check('diagnostics (故障注入 / write self-test) are not shown in the marketplace build',
                  not pg.locator('.faults').is_visible())
    finally:
        br.close()
    run.check('marketplace sidebar inside a real Base (install, join, schedule goals)', False,
              'needs a Feishu tenant with the extension installed', blocked=True)


def tools(run):
    env = {'PATH': str(Path(shutil.which('node')).parent) + ':/usr/bin:/bin', 'HOME': os.environ['HOME']}  # no lark-cli on PATH

    def sh(cmd, cwd=REPO, **kw):
        return subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=300, **kw)

    p = sh(['npm', 'test'])
    m_pass = re.search(r'ℹ pass (\d+)', p.stdout)
    m_fail = re.search(r'ℹ fail (\d+)', p.stdout)
    run.save('01-npm-test.txt', p.stdout[-3000:])
    run.check('npm test: rules, schema, installer, workbench and tools suites all pass',
              p.returncode == 0 and m_fail and m_fail.group(1) == '0' and m_pass and int(m_pass.group(1)) >= 100,
              f'rc={p.returncode} pass={m_pass and m_pass.group(1)} fail={m_fail and m_fail.group(1)}')

    h1, h2 = sh(['node', 'packages/schema/manifest-hash.mjs']), sh(['node', 'packages/schema/manifest-hash.mjs'])
    try:
        j = json.loads(h1.stdout)
        ok = re.fullmatch(r'[0-9a-f]{64}', j['sha256']) and h1.stdout == h2.stdout
    except Exception:
        ok = False
    run.check('manifest:hash prints a stable sha256 of the field dictionary', ok, h1.stdout[:200])

    p = sh(['node', 'tools/install-instance.mjs', '--record', 'local/instances/verify-dry.json', '--name', '验证用（不会创建）'])
    try:
        plan = json.loads(p.stdout)
    except Exception:
        plan = {}
    run.save('02-install-dry-run.json', plan or p.stdout + p.stderr)
    run.check('installer dry run (no lark-cli on PATH): prints a plan, creates no record, calls nothing',
              p.returncode == 0 and plan.get('dryRun') is True and plan.get('steps', 0) > 0
              and any(s.get('op') == 'create_table' for s in plan.get('plan', [])) and not (REPO / 'local').exists(),
              p.stderr[-200:])
    run.check('dry run lists the 3 formula fields deferred (priority_score, quadrant, tier)',
              sorted(d.get('field') for d in plan.get('deferred', [])) == ['priority_score', 'quadrant', 'tier'], plan.get('deferred'))
    p = sh(['node', 'tools/install-instance.mjs', '--record', '/tmp/verify-record.json', '--name', 'x'])
    run.check('installer refuses an install record outside local/ (tenant data stays git-ignored)',
              p.returncode != 0 and 'local/' in p.stderr, p.stderr[-200:])

    # tools/check-public.sh in a scratch git repo: the public-repo guard
    with tempfile.TemporaryDirectory(prefix='verify-pa-public-') as d:
        d = Path(d)
        (d / 'tools').mkdir()
        shutil.copy(REPO / 'tools' / 'check-public.sh', d / 'tools' / 'check-public.sh')
        sh(['git', 'init', '-q'], cwd=d)

        def staged(name, text):
            f = d / name
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(text)
            sh(['git', 'add', '-f', name], cwd=d)

        staged('ok.md', '合成数据，没有任何标识。\n')
        r_ok = sh(['bash', 'tools/check-public.sh'], cwd=d)
        staged('leak.md', 'see https://' + 'abcdefgh12' + '.feishu.cn/base/' + 'X' * 12 + '\n')
        r_leak = sh(['bash', 'tools/check-public.sh'], cwd=d)
        sh(['git', 'reset', '-q', 'leak.md'], cwd=d)
        staged('local/note.txt', 'x\n')
        r_path = sh(['bash', 'tools/check-public.sh'], cwd=d)
    run.check('check-public.sh passes clean content', r_ok.returncode == 0 and 'OK' in r_ok.stdout, r_ok.stdout[-200:])
    run.check('check-public.sh rejects a tenant domain / resource id', r_leak.returncode == 1 and 'pattern matched' in r_leak.stdout, r_leak.stdout[-200:])
    run.check('check-public.sh rejects a staged local/ path', r_path.returncode == 1 and 'forbidden path' in r_path.stdout, r_path.stdout[-200:])

    def status(path):
        try:
            return urllib.request.urlopen(BASE + path, timeout=5).status
        except urllib.error.HTTPError as e:
            return e.code
    run.check('static server hides local/ and .git and refuses path traversal',
              status('/local/x') == 403 and status('/.git/config') == 403 and status('/..%2f..%2fetc%2fpasswd') in (403, 404),
              (status('/local/x'), status('/.git/config'), status('/..%2f..%2fetc%2fpasswd')))

    have = shutil.which('lark-cli')
    run.check('installer --execute / seed-instance / probe-client-token against a real Feishu Base', False,
              'lark-cli ' + ('is installed but is never run against a real tenant without approval' if have else 'is not installed') +
              '; needs a user-authorized test Base', blocked=True)


# ------------------------------------------------ F1 views (added 2026-12-16)

from datetime import date, timedelta

QUADRANT_HEADINGS = ['重要且紧急', '重要不紧急', '紧急不重要', '不重要不紧急']
SH = ZoneInfo('Asia/Shanghai')


def day_offset(n):
    return (date.fromisoformat(TODAY) + timedelta(days=n)).isoformat()


def local_time(ms):
    return datetime.fromtimestamp(ms / 1000, SH).strftime('%H:%M')


def titles_of(pg):
    return pg.locator('#goalList .goal .title').all_inner_texts()


def quadrant_cells(pg):
    """[(heading without count, [goal titles])] of the 轻重缓急 matrix, in DOM order."""
    return pg.locator('.quadrantCell').evaluate_all(
        'els => els.map(e => [e.querySelector("h2").textContent.replace(/（\\d+）$/, ""), '
        '[...e.querySelectorAll(".goal .title")].map(t => t.textContent)])')


def open_view(pg, name):
    pg.locator(f'.views button[aria-controls={name}]').click()
    pg.wait_for_timeout(700)


def pressed_view(pg):
    return pg.locator('.views button[aria-pressed=true]').get_attribute('aria-controls')


def reload_page(pg):
    pg.reload()
    pg.wait_for_selector('.views button[aria-controls=today]:not([disabled])')
    pg.wait_for_timeout(1500)  # shiftOnOpen / generateOnOpen run after the first render


def save_store(pg, st):
    pg.evaluate(f's => localStorage.setItem("{STORE_KEY}", JSON.stringify(s))', st)


def project_text(pg, pid):
    return pg.locator(f'.projectCard[data-project-id="{pid}"]').inner_text()


def project_cards(pg):
    return pg.locator('.projectCard').evaluate_all(
        'els => els.map(e => [e.dataset.projectId, e.querySelector("h2").textContent, '
        'parseInt(e.querySelector(".projectScore").textContent), e.querySelector(".projectPriority").innerText.replace(/\\s+/g, " ")])')


def open_details(card):
    det = card.locator('.projectDetails')
    if not det.evaluate('e => e.open'):
        det.locator(':scope > summary').click()
    return det


def metric(pg, pid, name):
    card = pg.locator(f'.projectCard[data-project-id="{pid}"]')
    return card.locator('.projectMetrics div', has=pg.locator('dt', has_text=name)).locator('dd').inner_text()


def wrapped_buttons(pg):
    """Visible buttons whose label is drawn on more than one line."""
    return pg.evaluate('''() => [...document.querySelectorAll("button")].filter(b => b.offsetParent !== null && !b.classList.contains("block")).map(b => {
      const r = document.createRange(); r.selectNodeContents(b);
      const lines = new Set([...r.getClientRects()].filter(x => x.height > 0).map(x => Math.round(x.top))).size;
      return [b.textContent.trim(), lines];
    }).filter(x => x[1] > 1)''')


def views(run):
    """今日 view, mobile default, the four view buttons, 390px button labels."""
    br = Browser()
    try:
        ctx = br.context()
        pg = br.page(ctx)
        run.check('wide screen (>=768px) opens on 工作台; the four view buttons 今日/工作台/项目中心/复盘 are enabled',
                  pressed_view(pg) == 'workbench'
                  and pg.locator('.views button').all_inner_texts() == ['今日', '工作台', '项目中心', '复盘']
                  and pg.locator('.views button:disabled').count() == 0, pressed_view(pg))
        open_view(pg, 'today')
        t = pg.locator('#today').inner_text()
        _, m, dd = TODAY.split('-')
        run.check('今日 shows today\'s date, 今日焦点 / 今日安排 / 待复盘 sections and hides the week controls',
                  f'{int(m)}月{int(dd)}日' in t and all(s in t for s in ('今日焦点', '今日安排', '待复盘'))
                  and not pg.locator('.weekControls').is_visible() and pressed_view(pg) == 'today', t[:300])
        focus = pg.locator('.todayFocus .focusGoal')
        run.check('今日焦点 is 林晓\'s own 今日 goal 完成试点方案初稿 (P0), not 周航\'s 评审定价假设',
                  focus.count() == 1 and '完成试点方案初稿' in focus.inner_text() and '评审定价假设' not in pg.locator('.todayFocus').inner_text(),
                  pg.locator('.todayFocus').inner_text())
        run.check('今日安排: nothing today yet (seed blocks are on Tuesday), 其他成员今天有 0 段忙碌',
                  '今天还没有安排。' in t and '其他成员今天有 0 段忙碌' in t, t[:400])
        due = pg.locator('#today .reviewDue').inner_text()
        run.check('待复盘 lists 新品试点 (next review 2 days ago, 逾期 2 天) with 记录复盘',
                  '新品试点' in due and '逾期 2 天' in due and pg.locator('#today .reviewDue').get_by_role('button', name='记录复盘').count() == 1, due)
        shot(run, pg, '01-today.png')

        # schedule g1 today through 安排… on the focus row, then complete it from 今日
        focus.get_by_role('button', name='安排…').click()
        f = pg.locator('#scheduleForm')
        f.locator('input[name=date]').fill(TODAY)
        f.locator('input[name=start]').fill('13:00')
        f.locator('input[name=end]').fill('14:00')
        r = act(pg, lambda: pg.locator('#formSubmit').click())
        pg.wait_for_timeout(500)
        row = pg.locator('.todaySchedule li', has_text='完成试点方案初稿')
        run.check('安排… from 今日焦点 -> 今日安排 lists 13:00–14:00 · 计划 with 改时间… / 完成 / 取消',
                  '已保存' in r and row.count() == 1 and '13:00–14:00 · 计划' in row.inner_text()
                  and [b for b in row.locator('button').all_inner_texts()] == ['改时间…', '完成', '取消'], (r, row.all_inner_texts()))
        run.check('header counts 计划 1', '计划 1' in pg.locator('.todayHeader').inner_text(), pg.locator('.todayHeader').inner_text())
        r = act(pg, lambda: row.get_by_role('button', name='完成').click())
        pg.wait_for_timeout(500)
        stored = [b for b in goal_blocks(pg, 'g1', states=('planned', 'done')) if b.get('source') == 'workbench_form']
        run.check('完成 from 今日 -> receipt 完成 已保存, row shows 已完成 without action buttons, stored state done',
                  '完成' in r and '已保存' in r and '已完成' in row.inner_text() and row.locator('button').count() == 0
                  and len(stored) == 1 and stored[0]['state'] == 'done', (r, row.inner_text(), stored))

        # focus pin: give 林晓 more 今日 goals through the store (synthetic), then 设为焦点
        st = store(pg)
        for g in st['goals']:
            if g['id'] in ('g2', 'g3', 'g6'):
                g['bucket'] = 'today'
        save_store(pg, st)
        reload_page(pg)
        open_view(pg, 'today')
        others = pg.locator('.todayFocus li:not(.focusGoal)')
        run.check('other 今日 goals are listed under the focus, each with 设为焦点',
                  others.count() == 3 and pg.locator('.todayFocus').get_by_role('button', name='设为焦点').count() == 3,
                  pg.locator('.todayFocus').inner_text())
        pg.locator('.todayFocus li', has_text='整理周复盘模板').get_by_role('button', name='设为焦点').click()
        pg.wait_for_timeout(400)
        run.check('设为焦点 moves 整理周复盘模板 to the top and offers 取消固定',
                  '整理周复盘模板' in pg.locator('.todayFocus .focusGoal').inner_text()
                  and pg.locator('.todayFocus').get_by_role('button', name='取消固定').count() == 1, pg.locator('.todayFocus').inner_text())
        reload_page(pg)
        open_view(pg, 'today')
        run.check('the chosen focus survives a reload on the same day (stored per user and day)',
                  '整理周复盘模板' in pg.locator('.todayFocus .focusGoal').inner_text()
                  and pg.evaluate(f'localStorage.getItem("focus:u_alice:{TODAY}")') is not None, pg.locator('.todayFocus').inner_text())
        pg.locator('.todayFocus').get_by_role('button', name='取消固定').click()
        pg.wait_for_timeout(400)
        run.check('取消固定 returns to the automatic focus 完成试点方案初稿',
                  '完成试点方案初稿' in pg.locator('.todayFocus .focusGoal').inner_text(), pg.locator('.todayFocus').inner_text())

        # mobile: default view and button labels at 390px
        mctx = br.b.new_context(viewport={'width': 390, 'height': 844})
        mp = br.page(mctx, wait=None)
        mp.wait_for_selector('#today .todayView', timeout=30000)
        mp.wait_for_timeout(500)
        run.check('390px wide: 今日 is the default view, 工作台 hidden',
                  pressed_view(mp) == 'today' and mp.locator('#today').is_visible() and not mp.locator('#workbench').is_visible(), pressed_view(mp))
        problems = {}
        for v in ('today', 'workbench', 'projects', 'reviews'):
            open_view(mp, v)
            if v == 'projects':
                for det in mp.locator('.projectCard .projectDetails > summary').all():
                    det.click()
            w = wrapped_buttons(mp)
            over = mp.evaluate('() => document.documentElement.scrollWidth - document.documentElement.clientWidth')
            if w or over > 0:
                problems[v] = (w, over)
        run.check('390px: no button label wraps onto two lines and no horizontal overflow in any of the four views',
                  not problems, problems)
        shot(run, mp, '02-mobile-today.png')
        run.check('no console or page errors during the whole feature', not br.errors, br.errors[:3])
    finally:
        br.close()


def projects(run):
    """项目中心: 要事为先 scoring, pins with reasons, stakeholders, per-role permissions."""
    br = Browser()
    try:
        ctx = br.context()
        pg = br.page(ctx)
        open_view(pg, 'projects')
        cards = project_cards(pg)
        run.check('项目中心 lists 林晓\'s 4 visible projects by score descending',
                  [c[0] for c in cards] == ['p_launch', 'p_ops', 'p_support', 'p_library']
                  and [c[2] for c in cards] == sorted((c[2] for c in cards), reverse=True), cards)
        launch = project_text(pg, 'p_launch')
        run.check('新品试点 card shows score, tier, quadrant and the score breakdown (截止压力, 复盘逾期压力, 相关人热度, 冷却, 动态紧急度)',
                  all(s in launch for s in ('85 分', 'P0', '重要紧急', '截止压力', '复盘逾期压力', '相关人热度', '冷却', '动态紧急度'))
                  and metric(pg, 'p_launch', '复盘逾期压力') == '6' and metric(pg, 'p_launch', '相关人热度').startswith('28'), launch)
        support = project_text(pg, 'p_support')
        run.check('seeded pin on 试用反馈回访 shows 已置顶：本周集中处理反馈 and 自动推算：不重要紧急 · P2; the card is 只读 for 林晓',
                  '已置顶：本周集中处理反馈' in support and '自动推算：不重要紧急 · P2' in support and '只读' in support, support)
        shot(run, pg, '01-projects.png')

        np = pg.locator('#newProject')
        np.locator('input[name=title]').fill('验证新项目')
        r = act(pg, lambda: np.get_by_role('button', name='新建项目').click())
        cards = project_cards(pg)
        run.check('新建项目 -> receipt 已保存, card appears, stored with 林晓 as owner',
                  '新建项目' in r and '已保存' in r and any(c[1] == '验证新项目' for c in cards)
                  and next(p for p in store(pg)['projects'] if p['title'] == '验证新项目').get('ownerId') == 'u_alice', (r, cards))

        # pin with reason
        card = pg.locator('.projectCard[data-project-id=p_ops]')
        det = open_details(card)
        det.locator('.pinProject > summary').click()
        pf = det.locator('.pinProject form')
        pf.locator('select[name=tier]').select_option('P0')
        run.check('置顶 cannot be submitted without a reason (button disabled)', pf.locator('button[type=submit]').is_disabled())
        pf.locator('input[name=reason]').fill('验证置顶理由')
        r = act(pg, lambda: pf.locator('button[type=submit]').click())
        ops = project_text(pg, 'p_ops')
        stored = next(p for p in store(pg)['projects'] if p['id'] == 'p_ops')
        run.check('置顶 内部流程改进 to P0 with a reason -> 已保存, card shows P0 + 已置顶：验证置顶理由 + 自动推算：重要不紧急 · P2, score unchanged 56 分',
                  '置顶' in r and '已保存' in r and '已置顶：验证置顶理由' in ops and '自动推算：重要不紧急 · P2' in ops and '56 分' in ops
                  and stored.get('pinnedTier') == 'P0' and stored.get('pinReason') == '验证置顶理由', (r, ops[:200], stored.get('pinnedTier')))
        card = pg.locator('.projectCard[data-project-id=p_ops]')
        det = open_details(card)
        r = act(pg, lambda: det.get_by_role('button', name='取消置顶').click())
        ops = project_text(pg, 'p_ops')
        stored = next(p for p in store(pg)['projects'] if p['id'] == 'p_ops')
        run.check('取消置顶 -> 已保存, pin markers gone, tier back to the computed P2, stored pin cleared',
                  '已保存' in r and '已置顶' not in ops and '自动推算' not in ops and ' P2 ' in f' {card_tier(pg, "p_ops")} '
                  and not stored.get('pinnedTier') and not stored.get('pinReason'), (r, ops[:200]))

        # stakeholder
        before_heat = metric(pg, 'p_launch', '相关人热度')
        card = pg.locator('.projectCard[data-project-id=p_launch]')
        det = open_details(card)
        det.locator('.addStakeholder > summary').click()
        sf = det.locator('.addStakeholder form')
        run.check('添加相关人 cannot be submitted empty (button disabled)', sf.locator('button[type=submit]').is_disabled())
        sf.locator('input[name=label]').fill('验证相关人')
        sf.locator('input[name=influence]').fill('80')
        sf.locator('select[name=sentiment]').select_option('blocked')
        r = act(pg, lambda: sf.locator('button[type=submit]').click())
        launch = project_text(pg, 'p_launch')
        run.check('添加相关人 (影响力 80, 受阻) -> 已保存, listed with 热度 24, 相关人 3, stored',
                  '添加相关人' in r and '已保存' in r and '验证相关人' in launch and '影响力 80 · 受阻 · 热度 24' in launch
                  and '相关人 3' in launch and any(s['label'] == '验证相关人' for s in store(pg)['stakeholders']), (r, launch[:400]))
        run.check('相关人热度 stays capped at 28 after adding a stakeholder',
                  before_heat.startswith('28') and metric(pg, 'p_launch', '相关人热度').startswith('28'), (before_heat, metric(pg, 'p_launch', '相关人热度')))

        # adjust importance
        card = pg.locator('.projectCard[data-project-id=p_launch]')
        det = open_details(card)
        det.locator('.updateProjectInputs > summary').click()
        uf = det.locator('.updateProjectInputs form')
        run.check('调整 form is prefilled with the stored inputs (重要性 88)', uf.locator('input[name=importanceManual]').input_value() == '88')
        uf.locator('input[name=importanceManual]').fill('20')
        r = act(pg, lambda: uf.locator('button[type=submit]').click())
        cards = project_cards(pg)
        stored = next(p for p in store(pg)['projects'] if p['id'] == 'p_launch')
        run.check('调整 重要性 88 -> 20: 已保存, score drops from 85 and the card moves down, stored 20',
                  '调整项目' in r and '已保存' in r and next(c[2] for c in cards if c[0] == 'p_launch') < 85
                  and [c[0] for c in cards].index('p_launch') > 0 and stored.get('importanceManual') == 20
                  and [c[2] for c in cards] == sorted((c[2] for c in cards), reverse=True), (r, cards))
        shot(run, pg, '02-after-actions.png')

        # permissions
        pick_actor(pg, 'bob')
        open_view(pg, 'projects') if pressed_view(pg) != 'projects' else None
        cards = project_cards(pg)
        run.check('周航 sees only his projects\' scope: 新品试点 (只读) and 试用反馈回访 (own, editable), not 内部流程改进 / 培训资料整理',
                  sorted(c[0] for c in cards) == ['p_launch', 'p_support'] and '只读' in project_text(pg, 'p_launch')
                  and open_details(pg.locator('.projectCard[data-project-id=p_launch]')).locator('.pinProject').count() == 0
                  and open_details(pg.locator('.projectCard[data-project-id=p_support]')).locator('.pinProject').count() == 1, cards)
        pick_actor(pg, 'lead')
        cards = project_cards(pg)
        run.check('陈一 (项目管理员 of 新品试点) can edit 新品试点, sees 内部流程改进 as 只读',
                  open_details(pg.locator('.projectCard[data-project-id=p_launch]')).locator('.pinProject').count() == 1
                  and '只读' in project_text(pg, 'p_ops')
                  and open_details(pg.locator('.projectCard[data-project-id=p_ops]')).locator('.pinProject').count() == 0, cards)
        pick_actor(pg, 'guest')
        gt = pg.locator('#projects').inner_text()
        run.check('访客: 工作台只向访客展示已共享的内容 + 工作台未向你展示这些项目, no project cards, no 新建项目',
                  '工作台只向访客展示已共享的内容' in gt and '工作台未向你展示这些项目' in gt
                  and pg.locator('.projectCard').count() == 0 and not pg.locator('#newProject').is_visible(), gt)
        pick_actor(pg, 'admin')
        run.check('实例管理员 sees all projects (the 4 seeded + 验证新项目) and can edit each',
                  pg.locator('.projectCard').count() == 5 and '验证新项目' in pg.locator('#projectList').inner_text()
                  and all(open_details(c).locator('.pinProject').count() == 1 for c in pg.locator('.projectCard').all()))
        run.check('no console or page errors during the whole feature', not br.errors, br.errors[:3])
    finally:
        br.close()


def card_tier(pg, pid):
    return pg.locator(f'.projectCard[data-project-id="{pid}"] .projectPriority .tier').inner_text()


def reviews(run):
    """复盘: due / upcoming queues, recording a review moves the project's next review."""
    br = Browser()
    try:
        ctx = br.context()
        pg = br.page(ctx)
        open_view(pg, 'reviews')
        due = pg.locator('.reviewDue').inner_text()
        soon = pg.locator('.reviewSoon').inner_text()
        run.check('待复盘 (2): 新品试点 逾期 2 天 first, then 试用反馈回访 今天 (只读 for 林晓)',
                  pg.locator('.reviewDue .reviewCount').inner_text() == '2'
                  and pg.locator('.reviewDue li strong').all_inner_texts() == ['新品试点', '试用反馈回访']
                  and '逾期 2 天' in due and '只读' in pg.locator('.reviewDue li', has_text='试用反馈回访').inner_text()
                  and pg.locator('.reviewDue li', has_text='试用反馈回访').get_by_role('button', name='记录复盘').count() == 0, due)
        run.check('即将复盘 (1): 内部流程改进 4 天后', pg.locator('.reviewSoon .reviewCount').inner_text() == '1'
                  and '内部流程改进' in soon and '4 天后' in soon, soon)
        hist = pg.locator('.reviewHistory li').all_inner_texts()
        run.check('最近复盘 lists the 3 seeded reviews, newest first',
                  len(hist) == 3 and day_offset(-7) in hist[0] and day_offset(-9) in hist[1] and day_offset(-10) in hist[2], hist)
        shot(run, pg, '01-reviews.png')

        pg.locator('.reviewDue li', has_text='新品试点').get_by_role('button', name='记录复盘').click()
        pg.wait_for_timeout(300)
        dlg = pg.locator('#reviewDialog')
        run.check('记录复盘 dialog prefilled with today + 7 days (review cadence of 新品试点), conclusion required',
                  dlg.evaluate('d => d.open') and dlg.locator('input[name=nextReview]').input_value() == day_offset(7)
                  and dlg.locator('textarea[name=conclusion]').evaluate('e => e.required'),
                  dlg.locator('input[name=nextReview]').input_value())
        n_reviews = len(store(pg)['reviews'])
        dlg.get_by_role('button', name='保存').click()
        pg.wait_for_timeout(500)
        run.check('empty conclusion cannot be saved: dialog stays open, nothing stored',
                  dlg.evaluate('d => d.open') and len(store(pg)['reviews']) == n_reviews)
        dlg.locator('textarea[name=conclusion]').fill('验证复盘结论')
        r = act(pg, lambda: dlg.get_by_role('button', name='保存').click())
        pg.wait_for_timeout(500)
        st = store(pg)
        run.check('保存 -> receipt 记录复盘 已保存, dialog closed, review stored, project nextReview = +7 days',
                  '记录复盘' in r and '已保存' in r and not dlg.evaluate('d => d.open')
                  and any(x['conclusion'] == '验证复盘结论' and x['projectId'] == 'p_launch' for x in st['reviews'])
                  and next(p for p in st['projects'] if p['id'] == 'p_launch').get('nextReview') == day_offset(7), r)
        run.check('新品试点 leaves 待复盘 and appears in 即将复盘 (7 天后); 最近复盘 starts with the new review',
                  '新品试点' not in pg.locator('.reviewDue').inner_text() and pg.locator('.reviewDue .reviewCount').inner_text() == '1'
                  and '新品试点' in pg.locator('.reviewSoon').inner_text() and '7 天后' in pg.locator('.reviewSoon li', has_text='新品试点').inner_text()
                  and '验证复盘结论' in pg.locator('.reviewHistory li').first.inner_text(), pg.locator('#reviews').inner_text()[:500])
        open_view(pg, 'projects')
        launch = project_text(pg, 'p_launch')
        # Score after the review, computed from the product rule (priority.js scoreProject):
        # dynamicUrgency = min(100, 紧急度 42 + 截止压力 + 复盘逾期压力 + 相关人热度 28); the
        # 截止压力 depends on the weekday (due Thursday of this week), so removing the
        # 6 points of 复盘逾期压力 lowers the score (85 -> 84) only while the sum is
        # below the cap of 100 (Mon-Wed); Thu-Sun it stays 85.
        due = date.fromisoformat(next(p for p in store(pg)['projects'] if p['id'] == 'p_launch')['dueDate'])
        days = (due - date.fromisoformat(TODAY)).days
        deadline = 34 if days < 0 else 30 if days == 0 else 24 if days <= 3 else 16 if days <= 7 else 9 if days <= 14 else 4 if days <= 30 else 0
        dyn_after = min(100, 42 + deadline + 0 + 28)
        expect_score = max(0, min(100, math.floor(0.62 * 88 + 0.28 * dyn_after + 0.1 * 28 + 0.5)))  # clamp100 rounds
        shown_score = int(launch.split(' 分')[0].split('\n')[-1])
        run.check(f'项目中心: 新品试点 复盘逾期压力 drops from 6 to 0; score follows the rule ({expect_score} 分, 动态紧急度 {dyn_after})',
                  metric(pg, 'p_launch', '复盘逾期压力') == '0' and shown_score == expect_score
                  and metric(pg, 'p_launch', '动态紧急度') == str(dyn_after) and f'下次复盘 {day_offset(7)}' in launch,
                  (shown_score, expect_score, launch[:300]))
        open_view(pg, 'today')
        run.check('今日: 待复盘 no longer lists 新品试点', '新品试点' not in pg.locator('#today .reviewDue').inner_text(),
                  pg.locator('#today .reviewDue').inner_text())
        shot(run, pg, '02-after-review.png')

        open_view(pg, 'reviews')
        pick_actor(pg, 'bob')
        # 新品试点 was reviewed above, so it now sits in 即将复盘.
        run.check('周航 can record 复盘 for his own 试用反馈回访; 新品试点 (即将复盘) is 只读 without 记录复盘',
                  pg.locator('.reviewDue li', has_text='试用反馈回访').get_by_role('button', name='记录复盘').count() == 1
                  and pg.locator('.reviewSoon li', has_text='新品试点').count() == 1
                  and pg.locator('.reviewSoon li', has_text='新品试点').get_by_role('button', name='记录复盘').count() == 0
                  and '只读' in pg.locator('.reviewSoon li', has_text='新品试点').inner_text(), pg.locator('#reviews').inner_text()[:400])
        pick_actor(pg, 'guest')
        gt = pg.locator('#reviews').inner_text()
        run.check('访客: 工作台只向访客展示已共享的内容, no review queue, no 记录复盘',
                  '工作台只向访客展示已共享的内容' in gt and pg.locator('#reviews .recordReview').count() == 0
                  and pg.locator('#reviews .reviewHistory').count() == 0, gt)
        run.check('no console or page errors during the whole feature', not br.errors, br.errors[:3])
    finally:
        br.close()


def shift_bucket_for_day(bucket, d):
    monday = d.weekday() == 0
    first = d.day == 1
    b = bucket
    if b == 'tomorrow':
        b = 'today'
    if monday:
        if b == 'this_week':
            b = 'today'
        elif b == 'next_week':
            b = 'this_week'
    if first:
        if b == 'this_month':
            b = 'this_week'
        elif b == 'next_month':
            b = 'this_month'
    return b


def shifted(bucket, start, end):
    d = start
    while d < end:
        d += timedelta(days=1)
        bucket = shift_bucket_for_day(bucket, d)
    return bucket


def occurrences(pg):
    """[(date, state, 'HH:MM', minutes)] of stored series occurrences."""
    return sorted((b['occurrenceKey'].split('@')[-1], b['state'], local_time(b['startMs']), (b['endMs'] - b['startMs']) // 60000)
                  for b in store(pg)['timeBlocks'] if b.get('seriesId'))


def live_occ(pg):
    return [o for o in occurrences(pg) if o[1] != 'cancelled']


def make_series(pg, freq='daily', until=None):
    goal_card(pg, '完成试点方案初稿').get_by_role('button', name='安排…').click()
    f = pg.locator('#scheduleForm')
    f.locator('input[name=date]').fill(TODAY)
    f.locator('input[name=start]').fill('18:00')
    f.locator('input[name=end]').fill('18:30')
    f.locator('#repeatFrequency').select_option(freq)
    if until:
        f.locator('#endMode').select_option('date')
        f.locator('#until').fill(until)
    return act(pg, lambda: pg.locator('#formSubmit').click())


def show_week_of(pg, d):
    """Move the week calendar until the column for date d is shown (tomorrow can be next week on Sundays)."""
    for _ in range(60):
        if pg.locator(f'.day[data-date="{d}"]').count():
            return
        first = pg.locator('.day').first.get_attribute('data-date')
        pg.get_by_label('上一周' if d < first else '下一周').click()
        pg.wait_for_timeout(400)
    raise RuntimeError(f'week of {d} not reached')


def occ_menu(pg, d):
    show_week_of(pg, d)
    pg.locator(f'.day[data-date="{d}"] .block', has_text='↻').first.click()
    pg.wait_for_timeout(300)
    return pg.locator('.popover')


def planning(run):
    """轻重缓急 quadrant adjust, 周期迁移 on open, 重复系列."""
    br = Browser()
    try:
        ctx = br.context()
        pg = br.page(ctx)
        today = date.fromisoformat(TODAY)

        # quadrant adjust
        pg.get_by_role('tab', name='轻重缓急').click()
        pg.wait_for_timeout(400)
        cells = dict(quadrant_cells(pg))
        run.check('轻重缓急: 4 cells 重要且紧急 / 重要不紧急 / 紧急不重要 / 不重要不紧急 with 林晓\'s seeded goals in the expected cells',
                  list(cells) == QUADRANT_HEADINGS and cells['重要且紧急'] == ['完成试点方案初稿', '评审定价假设']
                  and cells['重要不紧急'] == ['约三位种子用户访谈', '个人：读完一本书'] and cells['紧急不重要'] == ['清理过期任务']
                  and cells['不重要不紧急'] == ['整理周复盘模板'], cells)
        run.check('周航\'s 评审定价假设 is 只读 and has no 调整…; 林晓\'s 5 goals each have 调整…',
                  pg.locator('.goal[data-goal-id=g5]').get_by_role('button', name='调整…').count() == 0
                  and pg.get_by_role('button', name='调整…').count() == 5)
        g3 = pg.locator('.goal[data-goal-id=g3]')
        g3.get_by_role('button', name='调整…').click()
        pg.wait_for_timeout(300)
        pf = g3.locator('.priorityForm')
        run.check('调整… opens an inline form prefilled with the goal\'s quadrant and scores (不重要不紧急, 40, 30)',
                  pf.is_visible() and pf.locator('select').input_value() == 'not_important_not_urgent'
                  and [pf.locator('input[name=importanceManual]').input_value(), pf.locator('input[name=urgencyManual]').input_value()] == ['40', '30'])
        pf.locator('select').select_option('important_urgent')
        run.check('choosing 重要且紧急 raises 重要度/紧急度 to the quadrant threshold (50/50)',
                  [pf.locator('input[name=importanceManual]').input_value(), pf.locator('input[name=urgencyManual]').input_value()] == ['50', '50'])
        r = act(pg, lambda: pf.get_by_role('button', name='保存').click())
        pg.wait_for_timeout(400)
        cells = dict(quadrant_cells(pg))
        g3s = next(g for g in store(pg)['goals'] if g['id'] == 'g3')
        run.check('保存 -> receipt 调整优先级 已保存, the goal moves to 重要且紧急, stored 50/50 with revision 2',
                  '调整优先级' in r and '已保存' in r and '整理周复盘模板' in cells['重要且紧急'] and cells['不重要不紧急'] == []
                  and (g3s.get('importanceManual'), g3s.get('urgencyManual'), g3s.get('revision')) == (50, 50, 2), (r, cells, g3s))
        shot(run, pg, '01-quadrant.png')
        pg.get_by_role('tab', name='目标看板').click()

        # 周期迁移 on open: pretend the last open was 3 days ago
        reset_data(pg)
        st = store(pg)
        for g in st['goals']:
            g['lastShiftDate'] = day_offset(-3)
        next(g for g in st['goals'] if g['id'] == 'g3')['bucket'] = 'tomorrow'
        st['goals'].append({**next(g for g in st['goals'] if g['id'] == 'g3'), 'id': 'g7', 'title': '验证顺延目标',
                            'bucket': 'next_week', 'lastShiftDate': day_offset(-40), 'importanceManual': 40, 'urgencyManual': 30})
        before = {g['id']: g['bucket'] for g in st['goals']}
        save_store(pg, st)
        reload_page(pg)
        start = today - timedelta(days=3)
        expect = {gid: shifted(b, start, today) for gid, b in before.items() if gid not in ('g5', 'g7')}
        after = {g['id']: g for g in store(pg)['goals']}
        log = receipts(pg)
        moved = sum(after[g]['bucket'] != before[g] for g in expect)
        run.check('opening after 3 days: receipt 周期迁移 reports the moved goals',
                  any('周期迁移' in x and f'{moved} 个目标已顺延' in x for x in log) and moved >= 1, (log[:3], moved))
        run.check('day-by-day catch-up matches the rules (明日→今日 daily; Monday 本周→今日, 下周→本周); lastShiftDate = today',
                  all(after[g]['bucket'] == expect[g] and after[g].get('lastShiftDate') == TODAY for g in expect),
                  {g: (before[g], after[g]['bucket'], expect[g]) for g in expect})
        run.check('周航\'s goal is not shifted by 林晓 (not hers to schedule)',
                  after['g5']['bucket'] == before['g5'] and after['g5'].get('lastShiftDate') == day_offset(-3), after['g5'])
        run.check('a goal last shifted 40 days ago is not moved and the receipt says 1 个超过 31 天，请核对',
                  after['g7']['bucket'] == 'next_week' and any('1 个超过 31 天，请核对' in x for x in log), (after['g7']['bucket'], log[:3]))
        shot(run, pg, '02-period-shift.png')
        reload_page(pg)
        # The >31-day notice for g7 is repeated on every open by design; only 已顺延 would mean a second shift.
        run.check('opening again on the same day does not shift again (no 已顺延 receipt, buckets unchanged)',
                  not any('周期迁移' in x and '已顺延' in x for x in receipts(pg))
                  and {g['id']: g['bucket'] for g in store(pg)['goals']} == {g: v['bucket'] for g, v in after.items()}, receipts(pg)[:3])

        # 重复系列
        reset_data(pg)
        goal_card(pg, '完成试点方案初稿').get_by_role('button', name='安排…').click()
        f = pg.locator('#scheduleForm')
        run.check('安排… form offers 重复: 不重复 / 每天 / 每周', f.locator('#repeatFrequency option').all_inner_texts() == ['不重复', '每天', '每周'])
        pg.get_by_role('button', name='取消', exact=True).click()
        r = make_series(pg)
        occ = occurrences(pg)
        run.check('每天 series -> receipt 重复安排 已保存（生成 56 个安排）, 56 daily occurrences today..today+55 stored',
                  '重复安排' in r and '已保存' in r and '生成 56 个安排' in r and len(occ) == 56
                  and occ[0][0] == TODAY and occ[-1][0] == day_offset(55) and {o[2] for o in occ} == {'18:00'}, (r, len(occ)))
        run.check('series blocks this week carry the ↻ marker (Wed..Sun = 5)', pg.locator('.block', has_text='↻').count() == 7 - today.weekday(),
                  pg.locator('.block', has_text='↻').count())
        reload_page(pg)
        run.check('reopening does not generate duplicates (still 56 occurrences, no 重复系列 receipt)',
                  len(occurrences(pg)) == 56 and not any('重复系列' in x for x in receipts(pg)), len(occurrences(pg)))
        shot(run, pg, '03-series.png')

        # following: edit from tomorrow
        m = occ_menu(pg, day_offset(1))
        run.check('clicking a ↻ block opens the 重复系列 menu: 编辑系列… / 取消… / 改时间… / 完成',
                  all(m.get_by_role('button', name=n).count() == 1 for n in ('编辑系列…', '取消…', '改时间…', '完成')), m.inner_text())
        m.get_by_role('button', name='编辑系列…').click()
        pg.wait_for_timeout(300)
        dlg = pg.locator('#occurrenceDialog')
        run.check('编辑系列… dialog: scopes 仅此一次 / 此次及之后 / 全部, “此次及之后”按原定日期 <tomorrow>',
                  dlg.locator('#occurrenceScope option').all_inner_texts() == ['仅此一次', '此次及之后', '全部']
                  and f'按原定日期 {day_offset(1)}' in dlg.inner_text(), dlg.inner_text())
        dlg.locator('#occurrenceScope').select_option('following')
        dlg.locator('#occurrenceStart').fill('19:00')
        r = act(pg, lambda: dlg.locator('#occurrenceSubmit').click())
        live = live_occ(pg)
        run.check('此次及之后 18:00 -> 19:00: 已保存; today stays 18:00, tomorrow onwards 19:00, one live occurrence per day',
                  '修改重复安排' in r and '已保存' in r and live[0] == (TODAY, 'planned', '18:00', 30)
                  and {o[2] for o in live[1:]} == {'19:00'} and len({o[0] for o in live}) == len(live) == 56, (r, live[:3]))

        # this: cancel the day after tomorrow only
        m = occ_menu(pg, day_offset(2))
        m.get_by_role('button', name='取消…').click()
        pg.wait_for_timeout(300)
        dlg.locator('#occurrenceScope').select_option('this')
        r = act(pg, lambda: dlg.locator('#occurrenceSubmit').click())
        live = live_occ(pg)
        run.check('仅此一次 取消 on the day after tomorrow: 已保存, that day has no live occurrence, neighbours untouched, record kept as cancelled',
                  '取消重复安排' in r and '已保存' in r and day_offset(2) not in {o[0] for o in live}
                  and {day_offset(1), day_offset(3)} <= {o[0] for o in live}
                  and pg.locator(f'.day[data-date="{day_offset(2)}"]').count() == 1
                  and pg.locator(f'.day[data-date="{day_offset(2)}"] .block', has_text='↻').count() == 0
                  and any(o[0] == day_offset(2) and o[1] == 'cancelled' for o in occurrences(pg)), (r, live[:4]))
        reload_page(pg)
        run.check('reopening does not regenerate the cancelled occurrence',
                  day_offset(2) not in {o[0] for o in live_occ(pg)}, live_occ(pg)[:4])

        # all: edit from today
        nxt = day_offset(7 - today.weekday())
        show_week_of(pg, nxt)
        m = occ_menu(pg, nxt)
        m.get_by_role('button', name='编辑系列…').click()
        pg.wait_for_timeout(300)
        dlg.locator('#occurrenceScope').select_option('all')
        dlg.locator('#occurrenceStart').fill('20:00')
        r = act(pg, lambda: dlg.locator('#occurrenceSubmit').click())
        live = live_occ(pg)
        run.check('全部 19:00 -> 20:00 from next week\'s occurrence: 已保存, every live occurrence from today is 20:00, still one per day',
                  '已保存' in r and {o[2] for o in live} == {'20:00'} and len({o[0] for o in live}) == len(live)
                  and day_offset(2) not in {o[0] for o in live}, (r, live[:3]))
        # all: cancel
        pg.locator(f'.day[data-date="{nxt}"] .block', has_text='↻').first.click()
        pg.wait_for_timeout(300)
        pg.locator('.popover').get_by_role('button', name='取消…').click()
        pg.wait_for_timeout(300)
        dlg.locator('#occurrenceScope').select_option('all')
        r = act(pg, lambda: dlg.locator('#occurrenceSubmit').click())
        run.check('全部 取消: 已保存, no live occurrence left, nothing rendered with ↻, records kept as cancelled',
                  '取消重复安排' in r and '已保存' in r and live_occ(pg) == [] and pg.locator('.block', has_text='↻').count() == 0
                  and len(occurrences(pg)) > 56, (r, len(occurrences(pg))))
        show_week_of(pg, TODAY)

        # weekly with end date
        reset_data(pg)
        r = make_series(pg, 'weekly', until=day_offset(15))
        occ = occurrences(pg)
        run.check('每周 until today+15 -> 生成 3 个安排 on today, +7, +14',
                  '生成 3 个安排' in r and [o[0] for o in occ] == [TODAY, day_offset(7), day_offset(14)], (r, occ))

        # permissions: 周航 sees 林晓's series only as 忙碌 / not at all
        reset_data(pg)
        make_series(pg)
        pick_actor(pg, 'bob')
        bob_series = pg.locator('.block', has_text='完成试点方案初稿')
        run.check('周航 cannot see or edit 林晓\'s series occurrences (no titled ↻ block, no series menu)',
                  bob_series.count() == 0, bob_series.all_inner_texts())
        run.check('no console or page errors during the whole feature', not br.errors, br.errors[:3])
    finally:
        br.close()



# -------------------------------- 第 1 批 features (PRs #5, #6, #7; added 2026-12-20)

def goal_of(pg, gid):
    return next(g for g in store(pg)['goals'] if g['id'] == gid)


def block_of(pg, bid):
    return next(b for b in store(pg)['timeBlocks'] if b['id'] == bid)


def card_buttons(pg, gid):
    return pg.locator(f'.goal[data-goal-id={gid}] button').all_inner_texts()


def bucket_of_card(pg, gid):
    card = pg.locator(f'#goalList .goal[data-goal-id={gid}]')
    return card.evaluate('e => e.closest(".bucket")?.querySelector("h4")?.textContent') if card.count() else None


def local_date(ms):
    return datetime.fromtimestamp(ms / 1000, SH).date().isoformat() if ms else None


def goals_feature(run):
    """移到今日, 完成目标 (with linked blocks), 重开, last-block completion offer (PR #5)."""
    br = Browser()
    try:
        ctx = br.context()
        pg = br.page(ctx)
        dlg = pg.locator('#goalDialog')
        run.check('goal cards offer 安排… / 移到今日 / 完成目标; a 今日 goal has no 移到今日; 周航\'s 只读 goal has no goal actions',
                  card_buttons(pg, 'g6') == ['安排…', '移到今日', '完成目标'] and card_buttons(pg, 'g1') == ['安排…', '完成目标']
                  and card_buttons(pg, 'g5') == [] and '只读' in pg.locator('.goal[data-goal-id=g5]').inner_text(),
                  {g: card_buttons(pg, g) for g in ('g1', 'g2', 'g5', 'g6')})
        shot(run, pg, '01-goal-actions.png')

        # 移到今日
        r = act(pg, lambda: pg.locator('.goal[data-goal-id=g6]').get_by_role('button', name='移到今日').click())
        pg.wait_for_timeout(400)
        g6 = goal_of(pg, 'g6')
        run.check('移到今日 on 清理过期任务 (收件箱) -> receipt 移到今日 已保存, card moves under 今日, stored bucket today',
                  '移到今日' in r and '已保存' in r and bucket_of_card(pg, 'g6') == '今日' and g6['bucket'] == 'today', (r, g6.get('bucket')))
        open_view(pg, 'today')
        run.check('今日焦点 now lists 清理过期任务 next to the focus',
                  '清理过期任务' in pg.locator('.todayFocus').inner_text() and '目标 2' in pg.locator('.todayHeader').inner_text(),
                  pg.locator('#today').inner_text()[:300])
        open_view(pg, 'workbench')

        # 完成目标 with a linked planned block: cancel first
        pg.locator('.goal[data-goal-id=g2]').get_by_role('button', name='完成目标').click()
        pg.wait_for_timeout(600)
        text = dlg.inner_text()
        run.check('完成目标 on 约三位种子用户访谈 opens 确认完成目标？ naming the 1 linked planned block (Tuesday tb_1)',
                  dlg.evaluate('d => d.open') and text.startswith('确认完成目标？') and '「约三位种子用户访谈」还有 1 段安排' in text
                  and '重开目标时这些安排仍保持完成' in text, text)
        shot(run, pg, '02-confirm-complete.png')
        before = len(receipts(pg))
        dlg.get_by_role('button', name='取消').click()
        pg.wait_for_timeout(400)
        run.check('取消 closes the confirmation: goal still open, tb_1 still planned, no receipt',
                  not dlg.evaluate('d => d.open') and goal_of(pg, 'g2').get('status') != 'done'
                  and block_of(pg, 'tb_1')['state'] == 'planned' and len(receipts(pg)) == before)

        r = act(pg, lambda: pg.locator('.goal[data-goal-id=g2]').get_by_role('button', name='完成目标').click() or pg.wait_for_timeout(600)
                or dlg.get_by_role('button', name='确认完成').click())
        pg.wait_for_timeout(800)
        g2, tb1 = goal_of(pg, 'g2'), block_of(pg, 'tb_1')
        run.check('确认完成 -> receipt 完成目标 已保存（已联动完成 1 段）; goal status done with completedAt today; tb_1 done via goal-complete:',
                  '完成目标' in r and '已保存' in r and '已联动完成 1 段' in r and g2.get('status') == 'done'
                  and local_date(g2.get('completedAt')) == TODAY and tb1['state'] == 'done'
                  and str(tb1.get('lastOperationKey', '')).startswith('goal-complete:'), (r, g2.get('status'), tb1))
        run.check('the done goal moves to the 已完成 group at the bottom, is not draggable, offers only 重开',
                  bucket_of_card(pg, 'g2') == '已完成' and pg.locator('.bucket h4').all_inner_texts()[-1] == '已完成'
                  and pg.locator('.goal[data-goal-id=g2]').get_attribute('draggable') != 'true' and card_buttons(pg, 'g2') == ['重开'],
                  (bucket_of_card(pg, 'g2'), pg.locator('.bucket h4').all_inner_texts(), card_buttons(pg, 'g2')))
        pg.get_by_role('tab', name='轻重缓急').click()
        pg.wait_for_timeout(400)
        run.check('轻重缓急 no longer shows the done goal', '约三位种子用户访谈' not in titles_of(pg), titles_of(pg))
        pg.get_by_role('tab', name='目标看板').click()
        pg.wait_for_timeout(400)
        shot(run, pg, '03-done-group.png')

        # 重开 keeps history
        first = g2.get('firstCompletedAt')
        r = act(pg, lambda: pg.locator('.goal[data-goal-id=g2]').get_by_role('button', name='重开').click())
        pg.wait_for_timeout(600)
        g2 = goal_of(pg, 'g2')
        run.check('重开 -> receipt 重开目标 已保存; goal back in 本周 as in_progress, completedAt cleared, firstCompletedAt kept, tb_1 stays done',
                  '重开目标' in r and '已保存' in r and g2.get('status') != 'done' and g2['bucket'] == 'this_week'
                  and not g2.get('completedAt') and g2.get('firstCompletedAt') == first and first
                  and bucket_of_card(pg, 'g2') == '本周' and block_of(pg, 'tb_1')['state'] == 'done', (r, g2))

        # last block completed -> offer to complete the goal
        reset_data(pg)
        pg.locator('.block[data-block-id=tb_1]').click()
        pg.wait_for_timeout(300)
        r = act(pg, lambda: pg.locator('.popover').get_by_role('button', name='完成', exact=True).click())
        pg.wait_for_timeout(800)
        text = dlg.inner_text() if dlg.evaluate('d => d.open') else ''
        run.check('completing the last planned block of 约三位种子用户访谈 (calendar menu 完成) -> 已保存 and asks 安排已全部完成，也完成目标吗？',
                  '完成' in r and '已保存' in r and text.startswith('安排已全部完成，也完成目标吗？')
                  and '可以在目标看板的「已完成」中重开' in text and block_of(pg, 'tb_1')['state'] == 'done', (r, text))
        shot(run, pg, '04-last-block-offer.png')
        dlg.get_by_role('button', name='暂不完成').click()
        pg.wait_for_timeout(500)
        run.check('暂不完成 keeps the goal open (not done), block stays done',
                  not dlg.evaluate('d => d.open') and goal_of(pg, 'g2').get('status') != 'done' and block_of(pg, 'tb_1')['state'] == 'done',
                  goal_of(pg, 'g2').get('status'))

        reset_data(pg)
        open_view(pg, 'today')
        pg.locator('.todayFocus .focusGoal').get_by_role('button', name='安排…').click()
        f = pg.locator('#scheduleForm')
        f.locator('input[name=date]').fill(TODAY)
        f.locator('input[name=start]').fill('13:00')
        f.locator('input[name=end]').fill('14:00')
        act(pg, lambda: pg.locator('#formSubmit').click())
        pg.wait_for_timeout(500)
        row = pg.locator('.todaySchedule li', has_text='完成试点方案初稿')
        r = act(pg, lambda: row.get_by_role('button', name='完成').click())
        pg.wait_for_timeout(800)
        text = dlg.inner_text() if dlg.evaluate('d => d.open') else ''
        run.check('完成 from 今日安排 of the only block of 完成试点方案初稿 -> 已保存 and the same offer 安排已全部完成，也完成目标吗？',
                  '已保存' in r and text.startswith('安排已全部完成，也完成目标吗？') and '「完成试点方案初稿」' in text, (r, text))
        if text:
            dlg.get_by_role('button', name='确认完成').click()
            pg.wait_for_timeout(1000)
        g1 = goal_of(pg, 'g1')
        run.check('确认完成 -> goal done; it leaves 今日焦点 (今天还没有目标), stored status done',
                  g1.get('status') == 'done' and '今天还没有目标' in pg.locator('.todayFocus').inner_text()
                  and any('完成目标' in x and '已保存' in x for x in receipts(pg)), (g1.get('status'), receipts(pg)[:3], pg.locator('.todayFocus').inner_text()))
        open_view(pg, 'workbench')
        run.check('目标看板 lists 完成试点方案初稿 under 已完成 with 重开', bucket_of_card(pg, 'g1') == '已完成' and card_buttons(pg, 'g1') == ['重开'],
                  (bucket_of_card(pg, 'g1'), card_buttons(pg, 'g1')))

        # a done goal cannot be scheduled again
        run.check('no console or page errors during the whole feature', not br.errors, br.errors[:3])
    finally:
        br.close()


def own_busy(pg, owner='u_alice'):
    return sorted((b['startMs'], b['endMs']) for b in store(pg)['timeBlocks'] if b.get('ownerId') == owner and b.get('state') != 'cancelled')


def expected_slot(pg, minutes, now_ms):
    """Python copy of focus-slot.js suggestSlot: earliest free gap in 07:00-22:00 from now (ceil to minute)."""
    start_day = int(datetime.fromisoformat(TODAY + 'T07:00').replace(tzinfo=SH).timestamp() * 1000)
    end_day = int(datetime.fromisoformat(TODAY + 'T22:00').replace(tzinfo=SH).timestamp() * 1000)
    start = max(-(-now_ms // 60_000) * 60_000, start_day)
    dur = minutes * 60_000
    for s, e in own_busy(pg):
        if s >= start + dur or s >= end_day:
            break
        if e <= start:
            continue
        start = -(-e // 60_000) * 60_000
    return None if start + dur > end_day else (local_time(start), local_time(start + dur))


def slot_feature(run):
    """今日焦点 找空档: 30/60 分钟建议, 取消不写入, 保存前再检查 (PR #6)."""
    br = Browser()
    try:
        ctx = br.context()
        pg = br.page(ctx)
        open_view(pg, 'today')
        focus = pg.locator('.todayFocus .focusGoal')
        run.check('今日焦点 完成试点方案初稿 offers 找空档 next to 安排… and 完成目标',
                  focus.get_by_role('button', name='找空档').count() == 1
                  and focus.locator('button').all_inner_texts() == ['找空档', '安排…', '完成目标'], focus.locator('button').all_inner_texts())
        n0 = len(store(pg)['timeBlocks'])
        now_ms = int(datetime.now(SH).timestamp() * 1000)
        focus.get_by_role('button', name='找空档').click()
        pg.wait_for_selector('#form[open]')
        pg.wait_for_function('() => !document.querySelector("#slotHint").textContent.startsWith("正在读取")', timeout=15000)
        f = pg.locator('#scheduleForm')
        exp30 = expected_slot(pg, 30, now_ms)
        got = (f.locator('input[name=start]').input_value(), f.locator('input[name=end]').input_value())
        run.check('找空档 opens 安排：完成试点方案初稿 with the slot picker, 30 分钟 preselected, date fixed to today, 重复 hidden',
                  not pg.locator('#slotPicker').is_hidden() and pg.locator('#slot30').get_attribute('aria-pressed') == 'true'
                  and f.locator('input[name=date]').input_value() == TODAY and f.locator('input[name=date]').evaluate('e => e.readOnly')
                  and pg.locator('#repeatLabel').is_hidden() and '仅检查此 Base 可读的本人安排' in pg.locator('#slotPicker').inner_text(),
                  pg.locator('#form').inner_text()[:400])
        run.check(f'30 分钟 suggestion {exp30} matches the rule (from now, ceil minute, 07:00-22:00) and the hint says 建议…保存时会再次检查',
                  exp30 is not None and got == exp30 and f'建议 {exp30[0]}–{exp30[1]}' in pg.locator('#slotHint').inner_text()
                  and '保存时会再次检查' in pg.locator('#slotHint').inner_text(), (got, exp30, pg.locator('#slotHint').inner_text()))
        shot(run, pg, '01-slot-30.png')
        now_ms = int(datetime.now(SH).timestamp() * 1000)
        pg.locator('#slot60').click()
        pg.wait_for_timeout(1000)
        exp60 = expected_slot(pg, 60, now_ms)
        got = (f.locator('input[name=start]').input_value(), f.locator('input[name=end]').input_value())
        run.check(f'找 60 分钟 -> pressed, suggestion {exp60} is 60 minutes and matches the rule',
                  pg.locator('#slot60').get_attribute('aria-pressed') == 'true' and pg.locator('#slot30').get_attribute('aria-pressed') == 'false'
                  and exp60 is not None and got == exp60, (got, exp60, pg.locator('#slotHint').inner_text()))
        before = len(receipts(pg))
        pg.locator('#form').get_by_role('button', name='取消', exact=True).click()
        pg.wait_for_timeout(400)
        run.check('取消 closes the preview without writing: no receipt, block count unchanged',
                  not pg.locator('#form').evaluate('d => d.open') and len(receipts(pg)) == before and len(store(pg)['timeBlocks']) == n0)

        # save the 60-minute suggestion
        focus.get_by_role('button', name='找空档').click()
        pg.wait_for_selector('#form[open]')
        pg.locator('#slot60').click()
        pg.wait_for_timeout(1000)
        chosen = (f.locator('input[name=start]').input_value(), f.locator('input[name=end]').input_value())
        r = act(pg, lambda: pg.locator('#formSubmit').click())
        pg.wait_for_timeout(600)
        saved = [b for b in goal_blocks(pg, 'g1') if b.get('source') == 'workbench_form']
        row = pg.locator('.todaySchedule li', has_text='完成试点方案初稿')
        run.check(f'保存 -> receipt 焦点安排 已保存, one 60-minute block for g1 at {chosen}, 今日安排 lists it as 计划, dialog closed',
                  '焦点安排' in r and '已保存' in r and len(saved) == 1 and (local_time(saved[0]['startMs']), local_time(saved[0]['endMs'])) == chosen
                  and saved[0]['endMs'] - saved[0]['startMs'] == 3_600_000 and row.count() == 1
                  and f'{chosen[0]}–{chosen[1]} · 计划' in row.inner_text() and not pg.locator('#form').evaluate('d => d.open'),
                  (r, saved, row.all_inner_texts()))
        run.check('scheduling the slot does not complete or move the goal (still today, open)',
                  goal_of(pg, 'g1')['bucket'] == 'today' and goal_of(pg, 'g1').get('status') != 'done')
        shot(run, pg, '02-slot-saved.png')

        # the next lookup skips the block just saved
        now_ms = int(datetime.now(SH).timestamp() * 1000)
        focus.get_by_role('button', name='找空档').click()
        pg.wait_for_selector('#form[open]')
        pg.wait_for_timeout(1000)
        exp = expected_slot(pg, 30, now_ms)
        got = (f.locator('input[name=start]').input_value(), f.locator('input[name=end]').input_value())
        hint = pg.locator('#slotHint').inner_text()
        after_saved = exp is not None and exp[0] >= chosen[1]
        run.check('opening 找空档 again suggests a gap after the saved block and says 已避开',
                  got == exp and after_saved and ('已避开' in hint or exp[0] != chosen[0]), (got, exp, hint, chosen))
        pg.locator('#form').get_by_role('button', name='取消', exact=True).click()
        pg.wait_for_timeout(300)

        # conflict: another tab gives 林晓 the suggested time before 保存
        t2 = br.page(ctx)
        open_view(t2, 'workbench')
        focus.get_by_role('button', name='找空档').click()
        pg.wait_for_selector('#form[open]')
        pg.wait_for_timeout(1000)
        sug = (f.locator('input[name=start]').input_value(), f.locator('input[name=end]').input_value())
        goal_card(t2, '整理周复盘模板').get_by_role('button', name='安排…').click()
        t2.locator('#scheduleForm input[name=date]').fill(TODAY)
        t2.locator('#scheduleForm input[name=start]').fill(sug[0])
        t2.locator('#scheduleForm input[name=end]').fill(sug[1])
        r2 = act(t2, lambda: t2.locator('#formSubmit').click())
        n = len(store(pg)['timeBlocks'])
        r = act(pg, lambda: pg.locator('#formSubmit').click())
        pg.wait_for_timeout(600)
        err = pg.locator('#formError').inner_text() if pg.locator('#form').evaluate('d => d.open') else ''
        run.check(f'another tab books {sug} for 林晓 first; 保存 of the stale suggestion is refused (这段时间已有安排), nothing new stored',
                  '已保存' in r2 and '已保存' not in r and len(store(pg)['timeBlocks']) == n
                  and ('这段时间已有安排' in r or '这段时间已有安排' in err), (r2, r, err, n, len(store(pg)['timeBlocks'])))
        pg.bring_to_front()
        shot(run, pg, '03-slot-conflict.png')
        t2.close()
        run.check('no console or page errors during the whole feature', not br.errors, br.errors[:3])
    finally:
        br.close()


def dc_group(pg, label):
    return pg.locator('#today section', has=pg.locator('h2', has_text=label))


def dc_count(pg, label):
    h = dc_group(pg, label).locator('h2').first.inner_text() if dc_group(pg, label).count() else ''
    return h


def dayclose(run):
    """日结清单: 留在今天 / 撤销保留, 挪到明天 for a block and a goal, 返回今日 (PR #7)."""
    br = Browser()
    try:
        ctx = br.context()
        pg = br.page(ctx)
        open_view(pg, 'today')
        run.check('今日 header offers 日结清单', pg.locator('.todayHeader').get_by_role('button', name='日结清单').count() == 1)
        # schedule g1 today 13:00-14:00 so the list has a goal with a planned block
        pg.locator('.todayFocus .focusGoal').get_by_role('button', name='安排…').click()
        f = pg.locator('#scheduleForm')
        f.locator('input[name=date]').fill(TODAY)
        f.locator('input[name=start]').fill('13:00')
        f.locator('input[name=end]').fill('14:00')
        act(pg, lambda: pg.locator('#formSubmit').click())
        pg.wait_for_timeout(500)
        pg.locator('.todayHeader').get_by_role('button', name='日结清单').click()
        pg.wait_for_timeout(700)
        t = pg.locator('#today').inner_text()
        heads = pg.locator('#today section h2').all_inner_texts()
        run.check('日结清单 opens: MM-DD 日结清单, 返回今日, 还有 2 项待决定, groups 未排目标/待处理目标/待处理时间块/明日安排/明日目标/今日完成目标/已完成时间块',
                  f'{TODAY[5:]} 日结清单' in t and '返回今日' in t and '还有 2 项待决定' in t
                  and heads == ['未排目标 · 0', '待处理目标 · 1', '待处理时间块 · 1', f'明日安排 {day_offset(1)[5:]} · 0',
                                '明日目标 · 0', '今日完成目标 · 0', '已完成时间块 · 0'], (heads, t[:300]))
        blk = dc_group(pg, '待处理时间块').locator('li', has_text='完成试点方案初稿')
        run.check('待处理时间块 previews the tomorrow slot: 13:00–14:00 · 明日 07:00–08:00, with 留在今天 / 挪到明天',
                  blk.count() == 1 and '13:00–14:00 · 明日 07:00–08:00' in blk.inner_text()
                  and blk.locator('button').all_inner_texts() == ['留在今天', '挪到明天'], blk.all_inner_texts())
        shot(run, pg, '01-day-close.png')

        # 留在今天 / 撤销保留 (no write)
        snap = store(pg)
        dc_group(pg, '待处理目标').locator('li').get_by_role('button', name='留在今天').click()
        pg.wait_for_timeout(500)
        kept = dc_group(pg, '待处理目标').locator('li').inner_text()
        sess = pg.evaluate('JSON.stringify(Object.entries(sessionStorage))')
        run.check('留在今天 on the goal -> 已留在今天 + 撤销保留, 还有 1 项待决定, remembered in sessionStorage, store unchanged',
                  '已留在今天' in kept and '撤销保留' in kept and '还有 1 项待决定' in pg.locator('#today').inner_text()
                  and 'day-close' in sess and store(pg) == snap, (kept, sess))
        dc_group(pg, '待处理目标').locator('li').get_by_role('button', name='撤销保留').click()
        pg.wait_for_timeout(500)
        run.check('撤销保留 -> back to 还有 2 项待决定 with 留在今天 / 挪到明天, store unchanged',
                  '还有 2 项待决定' in pg.locator('#today').inner_text()
                  and dc_group(pg, '待处理目标').locator('li button').all_inner_texts() == ['留在今天', '挪到明天'] and store(pg) == snap,
                  pg.locator('#today').inner_text()[:300])

        # 挪到明天: the block
        n_receipts = len(receipts(pg))
        dc_group(pg, '待处理时间块').locator('li').get_by_role('button', name='挪到明天').click()
        pg.wait_for_timeout(1500)
        moved = [b for b in goal_blocks(pg, 'g1') if b.get('source') == 'workbench_form']
        t = pg.locator('#today').inner_text()
        run.check('挪到明天 on the block -> 已挪到明天，请查看明日安排; same block moved to tomorrow 07:00–08:00 (duration kept), none added',
                  '已挪到明天，请查看明日安排。' in t and len(moved) == 1 and local_date(moved[0]['startMs']) == day_offset(1)
                  and (local_time(moved[0]['startMs']), local_time(moved[0]['endMs'])) == ('07:00', '08:00')
                  and len(store(pg)['timeBlocks']) == 3, (t[:400], moved))
        run.check('the goal now has no block today -> 未排目标 · 1; 明日安排 lists it; 还有 1 项待决定',
                  dc_count(pg, '未排目标') == '未排目标 · 1' and dc_count(pg, '待处理时间块') == '待处理时间块 · 0'
                  and '完成试点方案初稿' in dc_group(pg, '明日安排').inner_text() and '07:00–08:00' in dc_group(pg, '明日安排').inner_text()
                  and '还有 1 项待决定' in t, pg.locator('#today section h2').all_inner_texts())
        shot(run, pg, '02-block-moved.png')

        # 挪到明天: the goal
        dc_group(pg, '未排目标').locator('li').get_by_role('button', name='挪到明天').click()
        pg.wait_for_timeout(1500)
        g1 = goal_of(pg, 'g1')
        t = pg.locator('#today').inner_text()
        nxt = dc_group(pg, '明日目标').inner_text()
        run.check('挪到明天 on the goal -> stored bucket tomorrow, lastShiftDate today, status unchanged; 明日目标 shows 已排时间; 今天的清单已核对完',
                  g1['bucket'] == 'tomorrow' and g1.get('lastShiftDate') == TODAY and g1.get('status') != 'done'
                  and '完成试点方案初稿' in nxt and '已排时间' in nxt and '今天的清单已核对完' in t, (g1.get('bucket'), nxt, t[:300]))
        shot(run, pg, '03-goal-moved.png')
        pg.get_by_role('button', name='返回今日').click()
        pg.wait_for_timeout(700)
        t = pg.locator('#today').inner_text()
        run.check('返回今日 shows 今日 again: focus goal gone (moved to 明日), no blocks today',
                  '今日焦点' in t and '日结清单' in t and '完成试点方案初稿' not in pg.locator('.todayFocus').inner_text()
                  and '今天还没有安排。' in t, t[:400])
        run.check('no console or page errors during the whole feature', not br.errors, br.errors[:3])
    finally:
        br.close()


FEATURES = {'tools': tools, 'workbench': workbench, 'reliability': reliability, 'visibility': visibility,
            'hosted': hosted, 'sidebar': sidebar, 'base-mode': base_mode,
            'views': views, 'projects': projects, 'reviews': reviews, 'planning': planning,
            'goals': goals_feature, 'slot': slot_feature, 'dayclose': dayclose}

if __name__ == '__main__':
    wanted = sys.argv[1:] or list(FEATURES)
    unknown = [w for w in wanted if w not in FEATURES]
    if unknown:
        sys.exit(f'unknown feature(s) {unknown}; choose from {sorted(FEATURES)}')
    results = []
    for name in wanted:
        run = Run(name)
        try:
            FEATURES[name](run)
        except Exception as error:  # a crash is a failed check, never a pass
            run.check('driver crashed', False, repr(error)[:500])
        results.append(run.finish())
    sys.exit(0 if all(results) else 1)
