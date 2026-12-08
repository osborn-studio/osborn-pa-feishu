#!/usr/bin/env python3
"""Drive mapped osborn-pa-feishu features against the server launch.sh started.

Usage: drive.py [feature ...]   (default: all; features: see FEATURES below)
`workbench`, `reliability`, `visibility`, `hosted`, `sidebar`, `base-mode` drive
the real pages in system Chrome via Playwright (HTML5 drag and drop, the
dialog, the fault-injection menu); `tools` runs the repo's own CLIs.
Evidence: $VERIFY_ROOT/evidence/<stamp>-<feature>/summary.json (+ screenshots).
Exit 0 only if every check passed; BLOCKED never counts as a pass.
"""
import json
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
        run.check('drag a block inside the calendar -> Fri 11:00-12:00, duration kept, receipt 改期 已保存',
                  '改期' in r and '已保存' in r and moved.count() == 1 and block_when(pg, moved.first)[1] == '11:00–12:00', r)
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
        run.check('end before start -> 被拒绝, error shown in the dialog, nothing stored',
                  '被拒绝' in r and 'end_not_after_start' in pg.locator('#formError').inner_text()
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
        f.locator('input[name=title]').fill('验证私有目标')
        f.locator('input[name=private]').check()
        act(pg, lambda: f.get_by_role('button', name='添加').click())
        run.check('私有 goal shows the 私有 marker', '私有' in goal_card(pg, '验证私有目标').inner_text())
        run.check('side effect: both new goals are in the store with the chosen visibility',
                  {g['title']: g['visibility'] for g in store(pg)['goals'] if g['title'].startswith('验证')} == {'验证新建目标': 'project', '验证私有目标': 'private'})

        # views + navigation
        pg.get_by_role('tab', name='轻重缓急').click()
        pg.wait_for_timeout(400)
        scores = [int(re.search(r'分 (\d+)', t).group(1)) for t in pg.locator('.goal .meta').all_inner_texts()]
        run.check('轻重缓急 view: flat list (no bucket headings), highest score first',
                  pg.locator('.bucket').count() == 0 and scores == sorted(scores, reverse=True) and len(scores) >= 8, scores)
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

        # C8 faults do not leak into the next operation
        reset_data(pg)
        open_faults(pg)
        pg.locator('#lose').check()
        seed_g5 = len(goal_blocks(pg, 'g5'))  # 周航's seed block tb_2 belongs to g5
        r1 = act(pg, lambda: goal_card(pg, '评审定价假设').drag_to(slot(pg, 2, 4)))
        run.check('dropping someone else\'s goal as 林晓 -> 被拒绝 (forbidden), nothing stored',
                  '被拒绝' in r1 and 'forbidden' in r1 and len(goal_blocks(pg, 'g5')) == seed_g5, r1)
        run.check('the armed fault was consumed by the rejected command', not pg.locator('#lose').is_checked())
        r2 = act(pg, lambda: pg.locator('.block[data-block-id=tb_1]').drag_to(slot(pg, 3, 6)))
        run.check('next operation (move own block) -> 已保存, not 结果待确认', '已保存' in r2 and '待确认' not in r2, r2)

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
        run.check('访客: 当前身份没有可见目标 message, no quick-add form',
                  '当前身份没有可见目标（不是加载失败）' in pg.locator('#goalList').inner_text() and not pg.locator('#newGoal').is_visible())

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
    run.check(f'{label}: outside a Base it shows 未连接 and says it will not use local sample data',
              '不会改用本地样例数据' in msg, msg)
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


FEATURES = {'tools': tools, 'workbench': workbench, 'reliability': reliability, 'visibility': visibility,
            'hosted': hosted, 'sidebar': sidebar, 'base-mode': base_mode}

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
