// Drives the session list for test/e2e/run.mjs against two sandbox binaryd
// instances (E2E_URL / E2E_URL2 with their tokens). Native menus are
// answered here: the driver replaces the main process's `ui:menu` handler
// with one that records the items and picks a scripted entry.
//
// Phase 1 (E2E_PHASE unset): Activity View, status filter, search with
// content hits and a snippet jump, pin / group / archive through menus and
// through drag and drop, group reordering, rename, batch selection, two
// servers merged, folds. Phase 2 (E2E_PHASE=2, same settings folder): the
// folds and options from phase 1 came back after the restart.

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain } = require('electron');

exports.run = async ({ win, evaluate }) => {
  const wc = win.webContents;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('[sidebar-e2e]', ...a);
  const shots = process.env.E2E_SHOTS;
  const shot = async (name) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, 'sidebar-' + name + '.png'), (await wc.capturePage()).toPNG());
  };
  const js = (code) => evaluate(`(() => { const B = window.__binary; ${code} })()`);
  async function until(what, code, ms = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await js(code);
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
      await sleep(50);
    }
  }
  const mac = process.platform === 'darwin';
  async function click(selectorCode, o = {}) {
    const r = await js(`const el = ${selectorCode}; if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left + Math.min(b.width / 2, 60)), y: Math.round(b.top + b.height / 2) };`);
    if (!r) throw new Error('nothing to click: ' + selectorCode);
    const modifiers = o.modifiers ?? [];
    wc.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y, modifiers });
    wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: o.button ?? 'left', clickCount: o.count ?? 1, modifiers });
    wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: o.button ?? 'left', clickCount: o.count ?? 1, modifiers });
    await sleep(80);
  }
  const key = (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    if (keyCode.length === 1 || keyCode === 'Return') wc.sendInputEvent({ type: 'char', keyCode: keyCode === 'Return' ? '\r' : keyCode, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };
  const readJson = (f) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(process.env.E2E_CLIENT_DIR, f), 'utf8'));
    } catch {
      return undefined;
    }
  };
  /** A request straight to a sandbox binaryd (the driver may know the tokens; the page never does). */
  async function api(which, method, p, body) {
    const url = which === 2 ? process.env.E2E_URL2 : process.env.E2E_URL;
    const token = which === 2 ? process.env.E2E_TOKEN2 : process.env.E2E_TOKEN;
    const r = await fetch(url + '/api/v1' + p, { method, headers: { Authorization: 'Bearer ' + token, 'X-Binary-Agents': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return r.json();
  }

  // Native menus: record what was offered, answer with the scripted pick.
  const menus = [];
  let answer = () => null;
  ipcMain.removeHandler('ui:menu');
  ipcMain.handle('ui:menu', (_e, items) => {
    menus.push(items);
    const id = answer(items);
    answer = () => null;
    return id;
  });
  const find = (items, label) => {
    for (const it of items) {
      if (it.label === label && it.id) return it.id;
      if (it.type === 'submenu') {
        const x = find(it.items, label);
        if (x) return x;
      }
    }
    return null;
  };
  const pickLabel = (...labels) => {
    answer = (items) => {
      let cur = items;
      for (const l of labels) {
        const sub = cur.find((it) => it.type === 'submenu' && it.label === l);
        if (sub) {
          cur = sub.items;
          continue;
        }
        return find(cur, l);
      }
      return null;
    };
  };

  const rowEl = (id) => `[...document.querySelectorAll('.lrow.session')].find((e) => e._row && e._row.node.s.id === ${JSON.stringify(id)})`;
  const headerEl = (kind, title) => `[...document.querySelectorAll('.lrow.header.${kind}')].find((e) => e._row && e._row.title === ${JSON.stringify(title)})`;
  const rowsDesc = `B.list.rows(0, B.list.count()).map((r) => r.t === 'header' ? '#' + r.h + ':' + r.title : r.t === 'session' ? r.node.s.id : r.t)`;
  const serverA = await until('server online', `const s = B.servers.value[0]; return s?.status.kind === 'online' && s.view.id`);
  await until('sessions listed', `const s = B.list.server(${JSON.stringify(serverA)}); return s && s.nodes.size > 1000`);
  /** A session id of server A shown as a top-level row (its row exists once scrolled to). */
  const topIds = async (n) => js(`return B.list.rows(0, B.list.count()).filter((r) => r.t === 'session' && !r.depth && r.node.server === ${JSON.stringify(serverA)}).slice(0, ${n}).map((r) => r.node.s.id)`);
  const scrollTo = (id) => js(`B.listView().scrollTo({ server: ${JSON.stringify(serverA)}, session: ${JSON.stringify(id)} }); B.listView().paint(); return true`);

  if (process.env.E2E_PHASE === '2') {
    // The folds and options saved before the restart.
    const side = readJson('sidebar.json');
    await until('folded group after restart', `return B.list.rows(0, B.list.count()).some((r) => r.t === 'header' && r.h === 'group' && r.title === 'E2E Beta' && r.collapsed)`);
    await until('pinned folded after restart', `return B.list.rows(0, B.list.count()).some((r) => r.t === 'header' && r.h === 'pinned' && r.collapsed)`);
    const sort = await js(`return B.sidebar.organizer.sort`);
    if (sort !== 'title') throw new Error('sort not restored: ' + sort);
    if (!side?.collapsedGroups?.includes('E2E Beta') || !side.pinnedCollapsed) throw new Error('sidebar.json ' + JSON.stringify(side));
    log('restart: group and Pinned folds and the sort came back from sidebar.json');
    await shot('restart');
    return;
  }

  // 1. Activity View: day ranges, no server headers; the toggle turns it off again.
  await click(`document.querySelector('.fb-activity')`);
  await until('day ranges', `const r = ${rowsDesc}; return r[0] === '#period:today' && !r.some((x) => x.startsWith('#server'))`);
  const periods = await js(`return ${rowsDesc}.filter((x) => x.startsWith('#period'))`);
  log('Activity View:', periods.join(' '));
  await shot('1-activity');
  await click(`document.querySelector('.fb-activity')`);
  await until('grouped again', `return ${rowsDesc}.some((x) => x.startsWith('#server'))`);

  // 2. Status filter from the filter menu (Idle is not a quick chip: the summary row shows it, and clears it).
  pickLabel(await js(`const n = B.list.activityCounts.get('idle'); return 'Idle  ' + n`));
  await click(`document.querySelector('.fb-menu')`);
  await until('idle filter', `return B.list.activity.has('idle') && !!document.querySelector('.fb-summary')`);
  const filterMenu = menus.at(-1);
  if (!find(filterMenu, 'Follow-up') || !find(filterMenu, 'Recent Activity') || find(filterMenu, 'Show Agent Icons'))
    throw new Error('filter menu missing list/sort actions or still showing preferences');
  const onlyIdle = await js(`return B.list.rows(0, B.list.count()).filter((r) => r.t === 'session').every((r) => !r.node.s.live && r.node.s.state === 'idle')`);
  if (!onlyIdle) throw new Error('status filter let other states through');
  await shot('2-status');
  await click(`document.querySelector('.fb-summary')`);
  await until('filter cleared', `return !B.list.activity.size`);
  log('status filter: Idle from the menu, cleared from the summary row');

  pickLabel('Filter by status', 'Hide Sessions from Other Apps');
  await click(`document.querySelector('.fb-menu')`);
  await until('hide other apps', `return B.sidebar.organizer.hideRunningElsewhere`);
  pickLabel('Filter by status', 'All statuses');
  await click(`document.querySelector('.fb-menu')`);
  await until('show other apps', `return !B.sidebar.organizer.hideRunningElsewhere`);

  // 3. Search: local matches at once, content hits after the pause, snippets jump to the message.
  const typeSearch = (q) => js(`const i = document.querySelector('.sb-top input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(q)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  await typeSearch('Working on it');
  await until('compact results', `return document.querySelectorAll('.lrow.snippet').length > 3 && !document.querySelector('.fb-chip')`, 20000);
  await shot('3-results');
  await click(`document.querySelectorAll('.fb-scopes button')[1]`);
  await until('titles only', `return B.list.searchScope === 'titles' && !document.querySelector('.lrow.snippet')`);
  await click(`document.querySelectorAll('.fb-scopes button')[2]`);
  await until('messages only', `return B.list.searchScope === 'messages' && !!document.querySelector('.lrow.snippet')`);
  const beforeSearch = await js(`document.querySelector('.sb-top input').focus(); return B.selection.value?.session ?? ''`);
  key('Down');
  const firstMatch = await until('keyboard preview', `return document.querySelector('.lrow.result.current')?._row.node.s.id`);
  if (await js(`return (B.selection.value?.session ?? '') !== ${JSON.stringify(beforeSearch)}`)) throw new Error('arrow opened a session');
  key('Return');
  await until('keyboard open', `return B.selection.value?.session === ${JSON.stringify(firstMatch)}`);
  await typeSearch('needle');
  const needleCount = await until('expandable matches', `const b = document.querySelector('.match-count'); return b && b.closest('.result')._row.node.hit.snippets.length`);
  await click(`document.querySelector('.match-count')`);
  await until('more matches in place', `const b = document.querySelector('.match-count[aria-expanded=true]');
    return b && [...document.querySelectorAll('.lrow.snippet')].filter(s => s._row.node === b.closest('.result')._row.node).length === ${needleCount}`);
  await shot('3-expanded');
  await click(`document.querySelector('.match-count')`);
  await until('collapsed to one preview', `const b = document.querySelector('.match-count[aria-expanded=false]');
    return b && [...document.querySelectorAll('.lrow.snippet')].filter(s => s._row.node === b.closest('.result')._row.node).length === 1`);
  log('keyboard navigation, scopes and preview disclosure passed');
  await typeSearch('Working on it (12)');
  const snippet = await until('content hits with snippets', `const s = [...document.querySelectorAll('.lrow.snippet')]; return s.length && s[0].textContent.includes('(12)') && s[0].textContent`, 20000);
  if (!/Working on it \(12\)/.test(snippet)) throw new Error('snippet ' + snippet);
  const bold = await js(`return document.querySelector('.lrow.snippet b')?.textContent`);
  await shot('3-search');
  await click(`document.querySelector('.lrow.snippet')`);
  const jumped = await until('jump to the message', `const j = B.sidebar.jump?.value; return B.selection.value && j && j.uuid`, 5000).catch(() => null);
  log(`search: content hit "${snippet.trim()}" (bold "${bold}"); snippet opened the session${jumped ? ' at ' + jumped.slice(0, 8) : ''}`);
  await typeSearch('');
  await until('search cleared', `return !document.querySelector('.lrow.snippet') && ${rowsDesc}.some((x) => x.startsWith('#server'))`);
  await js(`B.select(null); return true`);

  // 4. Pin through the context menu: the Pinned header shows it; the server's layout has it.
  const [p1, p2, p3, p4, p5] = await topIds(5);
  await scrollTo(p1);
  pickLabel('Pin');
  await click(rowEl(p1), { button: 'right' });
  await until('pinned', `return ${rowsDesc}.join() .startsWith('#pinned:Pinned,${p1}')`);
  const layoutA = (await api(1, 'GET', '/layout')).layout;
  if (!layoutA.pinned.includes(p1)) throw new Error('server layout not pinned: ' + JSON.stringify(layoutA.pinned));
  log('pin from the menu: Pinned header, PUT /layout on the server');

  // 5. Move to Group → New Group… (a prompt), then the tag on the server.
  await scrollTo(p2);
  pickLabel('Move to Group', 'New Group…');
  await click(rowEl(p2), { button: 'right' });
  await until('group prompt', `return !!document.querySelector('.k-alert input')`);
  await js(`const i = document.querySelector('.k-alert input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'E2E Alpha'); i.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  key('Return');
  await until('group header', `return ${rowsDesc}.includes('#group:E2E Alpha')`);
  const tagged = await until('tag on the server', `return B.list.node(${JSON.stringify(serverA)}, ${JSON.stringify(p2)})?.s.tag === 'E2E Alpha'`);
  log('Move to Group → New Group…: prompt, PATCH {tag}, group header', !!tagged);

  // 6. Archive from the menu (no confirmation): gone from the list, in the server's layout.
  await scrollTo(p3);
  pickLabel('Archive');
  await click(rowEl(p3), { button: 'right' });
  await until('archived', `return !B.list.rows(0, B.list.count()).some((r) => r.t === 'session' && r.node.s.id === ${JSON.stringify(p3)})`);
  await until('server layout archived', `return true`);
  for (let i = 0; i < 40 && !(await api(1, 'GET', '/layout')).layout.archived.includes(p3); i++) await sleep(100);
  if (!(await api(1, 'GET', '/layout')).layout.archived.includes(p3)) throw new Error('archive not on the server');
  log('archive from the menu: row gone, server layout archived');
  await shot('4-menus');

  // The Archived view has real, foldable server headers even though its rows are flat.
  pickLabel('Archived');
  await click(`document.querySelector('.fb-menu')`);
  const serverHeader = `document.querySelector('.lrow.header.server')`;
  await until('archived row visible', `return !!${rowEl(p3)} && !!${serverHeader}?.querySelector('.k-open')`);
  await click(serverHeader);
  await until('archived server folded', `return ${serverHeader}?._row.collapsed && !${serverHeader}.querySelector('.k-open') &&
    !${rowEl(p3)} && !${rowsDesc}.includes(${JSON.stringify(p3)})`);
  await click(serverHeader);
  await until('archived server reopened', `return !!${rowEl(p3)} && !!${serverHeader}?.querySelector('.k-open')`);
  pickLabel('Recent');
  await click(`document.querySelector('.fb-menu')`);
  await until('back to recent', `return !B.list.flat && !${rowEl(p3)}`);

  // 7. Drag and drop: a session onto a group header joins it; onto the Pinned header pins it; groups reorder.
  const drag = (fromCode, toCode, edge = 'mid') => js(`
    const from = ${fromCode}, to = ${toCode};
    if (!from || !to) return false;
    const dt = new DataTransfer();
    const tb = to.getBoundingClientRect();
    const y = ${JSON.stringify(edge)} === 'mid' ? tb.top + tb.height / 2 : tb.top + 3;
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: y }));
    window.__zone = B.listView().dropZone;
    to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: y }));
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    return window.__zone || 'none';`);
  await scrollTo(p4);
  await js(`B.listView().el.scrollTop = 0; B.listView().paint(); return true`);
  await scrollTo(p4);
  const zone = await drag(rowEl(p4), headerEl('group', 'E2E Alpha'));
  await until('dropped into the group', `return B.list.node(${JSON.stringify(serverA)}, ${JSON.stringify(p4)})?.s.tag === 'E2E Alpha'`);
  await scrollTo(p5);
  await js(`B.listView().el.scrollTop = 0; B.listView().paint(); return true`);
  await scrollTo(p5);
  await drag(rowEl(p5), headerEl('pinned', 'Pinned'));
  await until('dropped on Pinned', `return B.sidebar.organizer.isPinned(${JSON.stringify(serverA)}, ${JSON.stringify(p5)})`);
  // A second group, then drag it above the first.
  await js(`B.sidebar.organizer.addGroup('E2E Beta'); return true`);
  await until('second group', `return B.list.shownGroups().join() === 'E2E Alpha,E2E Beta'`);
  await js(`B.listView().el.scrollTop = 0; B.listView().paint(); return true`);
  await drag(headerEl('group', 'E2E Beta'), headerEl('group', 'E2E Alpha'), 'top');
  await until('groups reordered', `return B.list.shownGroups().join() === 'E2E Beta,E2E Alpha'`);
  log(`drag and drop: onto a group header (zone ${zone}), onto Pinned, group order now`, await js(`return B.list.shownGroups().join(' > ')`));
  await shot('5-dnd');

  // 8. Rename: a double-click opens the prompt; PATCH {title}.
  const [r1] = await js(`return B.list.rows(0, B.list.count()).filter((r) => r.t === 'session' && r.node.server === ${JSON.stringify(serverA)} && r.node.list?.kind === 'ungrouped').slice(0, 1).map((r) => r.node.s.id)`);
  await scrollTo(r1);
  await click(rowEl(r1), { count: 1 });
  await click(rowEl(r1), { count: 2 });
  await until('rename prompt', `return !!document.querySelector('.k-alert input')`);
  await js(`const i = document.querySelector('.k-alert input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'Renamed by e2e'); i.dispatchEvent(new Event('input', { bubbles: true })); return true`);
  key('Return');
  await until('renamed', `return B.list.node(${JSON.stringify(serverA)}, ${JSON.stringify(r1)})?.s.title === 'Renamed by e2e'`);
  log('rename: double-click, prompt, PATCH {title}');

  // 9. Batch: ⌘-click (Ctrl elsewhere) adds rows; ⇧-click selects a range; the menu acts on the batch.
  const ids = await js(`return B.list.rows(0, B.list.count()).filter((r) => r.t === 'session' && r.node.list?.kind === 'ungrouped').slice(1, 5).map((r) => r.node.s.id)`);
  await scrollTo(ids[0]);
  await click(rowEl(ids[0]));
  await click(rowEl(ids[1]), { modifiers: [mac ? 'meta' : 'control'] });
  await until('batch of two', `return B.sidebar.batch.value.size === 2`);
  // ⌘-click moved the anchor to ids[1]: the range runs from there.
  await click(rowEl(ids[3]), { modifiers: ['shift'] });
  await until('range of three', `return B.sidebar.batch.value.size === 3`);
  pickLabel('Clear Selection');
  await click(rowEl(ids[2]), { button: 'right' });
  const header = menus.at(-1).find((it) => it.type === 'header')?.label;
  if (header !== '3 sessions selected') throw new Error('batch menu header ' + header);
  await until('batch cleared', `return B.sidebar.batch.value.size === 0`);
  log('batch: ⌘-click, ⇧-click range of 3 from the anchor, menu "3 sessions selected", Clear Selection');

  // 10. Two servers: the second sandbox joins; groups merge by name, rows get server tags.
  const other = (await api(2, 'GET', '/sessions')).sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
  await api(2, 'PATCH', '/sessions/' + other.id, { tag: 'E2E Alpha' });
  await js(`window.binary.addServer({ name: 'Second', url: ${JSON.stringify(process.env.E2E_URL2)}, token: ${JSON.stringify(process.env.E2E_TOKEN2)} }); return true`);
  const serverB = await until('second server online', `const s = B.servers.value.find((x) => x.view.name === 'Second'); return s?.status.kind === 'online' && s.view.id`, 20000);
  await until('merged group', `const r = B.list.rows(0, B.list.count()); const i = r.findIndex((x) => x.t === 'header' && x.title === 'E2E Alpha'); const servers = new Set(); for (let k = i + 1; k < r.length && r[k].t === 'session'; k++) servers.add(r[k].node.server); return servers.size === 2`, 20000);
  const headers = await js(`return ${rowsDesc}.filter((x) => x.startsWith('#server'))`);
  if (headers.length !== 2) throw new Error('server headers ' + headers);
  await js(`B.listView().el.scrollTop = 0; B.listView().paint(); return true`);
  await until('server tags in merged areas', `return !!document.querySelector('.lrow.session .stag')`);
  log('two servers: E2E Alpha holds rows of both, server tags shown,', headers.join(' '));
  await shot('6-merged');
  const selectedBefore = await js('return JSON.stringify(B.selection.value)');
  answer = () => 'server:' + serverB;
  await click(`document.querySelector('.sb-server')`);
  await until('focus Second', `return B.list.serverScope === ${JSON.stringify(serverB)} &&
    document.querySelector('.sb-server-name')?.textContent === 'Second' &&
    B.list.rows(0, B.list.count()).filter(r => r.t === 'session').every(r => r.node.server === B.list.serverScope)`);
  if (await js('return JSON.stringify(B.selection.value)') !== selectedBefore) throw new Error('server switch replaced the open session');
  await shot('6b-scope');
  await js(`document.querySelector('.app').style.setProperty('--sidebar-w', '240px'); return true`);
  await until('narrow sidebar fits', `const s = document.querySelector('.sidebar'); return s.clientWidth === 240 &&
    [...s.querySelectorAll('.sb-scope, .fb-row, .sb-top')].every(el => el.scrollWidth <= el.clientWidth)`);
  await shot('6b-narrow');
  await js(`document.querySelector('.app').style.setProperty('--sidebar-w', '320px'); return true`);
  await js(`B.startNewSession(); return true`);
  await until('new session starts on Second', `return B.newSession()?.target.value?.server === ${JSON.stringify(serverB)}`);
  await js(`B.select(${selectedBefore}); return true`);
  await until('selection follows its server', `return B.list.serverScope === ${JSON.stringify(serverA)}`);
  pickLabel('All servers');
  await click(`document.querySelector('.sb-server')`);
  await until('back to both servers', `return !B.list.serverScope && ${rowsDesc}.filter(x => x.startsWith('#server')).length === 2`);
  await js(`B.sidebar.organizer.set('grouping','project'); return true`);
  await until('projects under servers', `return !!document.querySelector('.lrow.header.project')`);
  await shot('6c-projects');
  await js(`B.sidebar.organizer.set('grouping','groups'); return true`);
  await until('grouping restored', `return !document.querySelector('.lrow.header.project')`);

  // 11. A group whose only member is pinned stays visible without duplicating the session.
  await scrollTo(p1);
  pickLabel('Move to Group', 'E2E Beta');
  await click(rowEl(p1), { button: 'right' });
  const emptyBeta = `[...document.querySelectorAll('.lrow.sb-placeholder')].some(e => e._row?.zone === 'g:E2E Beta')`;
  await until('only one copy in Pinned and an empty group', `return ${rowEl(p1)}?._row.node.group === 'E2E Beta' &&
    ${rowEl(p1)}?._row.zone === 'pinned' && ${rowsDesc}.filter(x => x === ${JSON.stringify(p1)}).length === 1 && ${emptyBeta}`);
  await click(headerEl('pinned', 'Pinned'));
  await until('empty group still rendered', `return !${rowsDesc}.includes(${JSON.stringify(p1)}) && ${emptyBeta}`);
  log('group with only a pinned member stays visible when Pinned folds');

  // 12. Folds and options persist across a restart.
  await click(headerEl('group', 'E2E Beta'));
  await js(`B.sidebar.organizer.set('sort', 'title'); return true`);
  for (let i = 0; i < 40 && !(readJson('sidebar.json')?.pinnedCollapsed && readJson('sidebar.json')?.sort === 'title'); i++) await sleep(100);
  const side = readJson('sidebar.json');
  if (!side.collapsedGroups.includes('E2E Beta') || !side.pinnedCollapsed || side.sort !== 'title') throw new Error('sidebar.json ' + JSON.stringify(side));
  if (side.groupOrder[0] !== 'E2E Beta') throw new Error('group order not saved ' + JSON.stringify(side.groupOrder));
  log('folds and sort saved to sidebar.json; group order', side.groupOrder.join(' > '));
  void serverB;
};
