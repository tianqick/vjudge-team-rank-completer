// ==UserScript==
// @name         VJudge 团队榜单补全
// @namespace    https://vjudge.net/
// @version      1.1.2
// @description  团队比赛榜单隐藏管理角色、保留已有提交，并补全尚未提交的普通成员。
// @author       Codex
// @license      MIT
// @match        https://vjudge.net/contest/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    "use strict";

    const SCRIPT_PREFIX = "vjtrc";
    const SYNTHETIC_ROW_SELECTOR = `tr[data-${SCRIPT_PREFIX}-row="1"]`;
    const SETTING_KEY = `${SCRIPT_PREFIX}:enabled`;
    const MEMBER_CACHE_TTL_MS = 60_000;
    const MEMBER_ERROR_TTL_MS = 15_000;
    const RECONCILE_DELAY_MS = 120;

    const state = {
        enabled: readEnabledSetting(),
        forceRefresh: false,
        reconcileTimer: null,
        requestGeneration: 0,
        memberCache: new Map(),
        memberErrors: new Map(),
        memberRequests: new Map(),
        observer: null,
    };

    function readEnabledSetting() {
        try {
            return localStorage.getItem(SETTING_KEY) !== "false";
        } catch (_) {
            return true;
        }
    }

    function writeEnabledSetting(enabled) {
        try {
            localStorage.setItem(SETTING_KEY, String(enabled));
        } catch (_) {
            // The script still works when storage is unavailable.
        }
    }

    function getContestId() {
        return location.pathname.match(/^\/contest\/(\d+)/)?.[1] ?? null;
    }

    function usernameFromHref(href) {
        if (!href) {
            return null;
        }

        try {
            const url = new URL(href, location.origin);
            const match = url.pathname.match(/^\/user\/([^/]+)\/?$/);
            return match ? decodeURIComponent(match[1]) : null;
        } catch (_) {
            return null;
        }
    }

    function normalizeUsername(username) {
        return username?.trim().toLowerCase() ?? "";
    }

    function normalizeDisplayName(name) {
        return name?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
    }

    function isRegularMemberRole(role) {
        const normalizedRole = String(role ?? "").trim().toLowerCase();
        return normalizedRole === "0" || normalizedRole === "成员" || normalizedRole === "member";
    }

    function findGroupUrl() {
        const groupLink = document.querySelector('a[href^="/group/"]');
        if (!groupLink) {
            return null;
        }

        try {
            const url = new URL(groupLink.getAttribute("href"), location.origin);
            return url.origin === location.origin ? url.href : null;
        } catch (_) {
            return null;
        }
    }

    function parseMembers(html) {
        const doc = new DOMParser().parseFromString(html, "text/html");
        const rows = Array.from(doc.querySelectorAll("#group-member-table tbody tr"));

        const tableMembers = rows.flatMap((row) => {
            const userLink = row.querySelector('a[href^="/user/"]');
            const username = usernameFromHref(userLink?.getAttribute("href"));
            if (!username) {
                return [];
            }

            const cells = row.cells;
            const role = cells[0]?.textContent?.trim() || "";
            return [{
                key: normalizeUsername(username),
                username,
                nickname: cells[1]?.textContent?.trim() || "",
                role,
                isRegularMember: isRegularMemberRole(role),
            }];
        });

        let embeddedMembers = [];
        const dataElement = doc.querySelector('textarea[name="dataJson"]');
        const dataText = dataElement?.value || dataElement?.textContent || "";
        if (dataText) {
            try {
                const data = JSON.parse(dataText);
                embeddedMembers = Array.isArray(data.memberBriefs)
                    ? data.memberBriefs.flatMap((member) => {
                        if (member.status !== undefined && Number(member.status) !== 1) {
                            return [];
                        }
                        const username = typeof member.username === "string" ? member.username.trim() : "";
                        if (!username) {
                            return [];
                        }
                        const role = member.role ?? "";
                        return [{
                            key: normalizeUsername(username),
                            username,
                            nickname: typeof member.nickName === "string" ? member.nickName.trim() : "",
                            role: String(role),
                            isRegularMember: isRegularMemberRole(role),
                        }];
                    })
                    : [];
            } catch (_) {
                // A rendered member table can still be used when embedded data is malformed.
            }
        }

        const uniqueMembers = new Map();
        for (const member of [...embeddedMembers, ...tableMembers]) {
            if (!uniqueMembers.has(member.key)) {
                uniqueMembers.set(member.key, member);
            }
        }

        if (uniqueMembers.size === 0) {
            throw new Error("团队成员表为空或当前账号无权访问");
        }

        return Array.from(uniqueMembers.values());
    }

    function hasFreshMemberCache(groupUrl) {
        const cached = state.memberCache.get(groupUrl);
        return Boolean(cached && Date.now() - cached.fetchedAt < MEMBER_CACHE_TTL_MS);
    }

    async function loadMembers(groupUrl, forceRefresh) {
        const cached = state.memberCache.get(groupUrl);
        if (!forceRefresh && hasFreshMemberCache(groupUrl)) {
            return cached.members;
        }

        const cachedError = state.memberErrors.get(groupUrl);
        const errorIsFresh = cachedError && Date.now() - cachedError.failedAt < MEMBER_ERROR_TTL_MS;
        if (!forceRefresh && errorIsFresh) {
            throw new Error(cachedError.message);
        }
        if (forceRefresh) {
            state.memberErrors.delete(groupUrl);
        }

        const pendingRequest = state.memberRequests.get(groupUrl);
        if (pendingRequest) {
            return pendingRequest;
        }

        const request = (async () => {
            try {
                const response = await fetch(groupUrl, {
                    credentials: "same-origin",
                    cache: "no-store",
                    headers: { Accept: "text/html" },
                });

                if (!response.ok) {
                    throw new Error(`读取团队成员失败（HTTP ${response.status}）`);
                }

                const members = parseMembers(await response.text());
                state.memberCache.set(groupUrl, { members, fetchedAt: Date.now() });
                state.memberErrors.delete(groupUrl);
                return members;
            } catch (error) {
                const message = error instanceof Error ? error.message : "读取团队成员失败";
                state.memberErrors.set(groupUrl, { message, failedAt: Date.now() });
                throw error;
            }
        })();

        state.memberRequests.set(groupUrl, request);
        try {
            return await request;
        } finally {
            if (state.memberRequests.get(groupUrl) === request) {
                state.memberRequests.delete(groupUrl);
            }
        }
    }

    function setText(element, text) {
        if (element && element.textContent !== text) {
            element.textContent = text;
        }
    }

    function ensureStyles() {
        if (document.getElementById(`${SCRIPT_PREFIX}-styles`)) {
            return;
        }

        const style = document.createElement("style");
        style.id = `${SCRIPT_PREFIX}-styles`;
        style.textContent = `
            .${SCRIPT_PREFIX}-controls {
                align-items: center;
                display: flex;
                flex-wrap: wrap;
                gap: 8px 14px;
                justify-content: flex-end;
                min-height: 34px;
                padding: 0 0 8px;
            }
            .${SCRIPT_PREFIX}-toggle {
                align-items: center;
                cursor: pointer;
                display: inline-flex;
                gap: 6px;
                margin: 0;
                white-space: nowrap;
            }
            .${SCRIPT_PREFIX}-toggle input {
                margin: 0;
            }
            .${SCRIPT_PREFIX}-summary {
                color: #6c757d;
                font-size: 0.875rem;
                min-width: 120px;
                text-align: right;
            }
            .${SCRIPT_PREFIX}-retry {
                align-items: center;
                background: transparent;
                border: 1px solid #adb5bd;
                border-radius: 4px;
                color: inherit;
                cursor: pointer;
                display: inline-flex;
                font: inherit;
                height: 28px;
                justify-content: center;
                padding: 0;
                width: 28px;
            }
            .${SCRIPT_PREFIX}-retry:hover {
                background: rgba(108, 117, 125, 0.1);
            }
            #contest-rank-table tbody tr.${SCRIPT_PREFIX}-row > td {
                background-color: rgba(108, 117, 125, 0.06);
                color: #6c757d;
            }
            #contest-rank-table tbody tr.${SCRIPT_PREFIX}-hidden-row {
                display: none !important;
            }
            .${SCRIPT_PREFIX}-status {
                display: block;
                font-size: 0.75rem;
                font-weight: 400;
                line-height: 1.2;
                margin-top: 2px;
            }
        `;
        document.head.append(style);
    }

    function ensureControls(rankTable) {
        ensureStyles();

        let controls = document.querySelector(`.${SCRIPT_PREFIX}-controls`);
        const tableContainer = rankTable.closest(".contest-rank-table-scroll") || rankTable.parentElement;
        if (!controls) {
            controls = document.createElement("div");
            controls.className = `${SCRIPT_PREFIX}-controls`;
            controls.dataset.vjtrcControl = "1";

            const label = document.createElement("label");
            label.className = `${SCRIPT_PREFIX}-toggle`;

            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.checked = state.enabled;
            checkbox.setAttribute("aria-label", "隐藏管理角色并补全未提交成员");
            checkbox.addEventListener("change", () => {
                state.enabled = checkbox.checked;
                writeEnabledSetting(state.enabled);
                scheduleReconcile();
            });

            const labelText = document.createElement("span");
            labelText.textContent = "隐藏管理并补全成员";

            const summary = document.createElement("span");
            summary.className = `${SCRIPT_PREFIX}-summary`;
            summary.setAttribute("role", "status");
            summary.setAttribute("aria-live", "polite");

            const retryButton = document.createElement("button");
            retryButton.type = "button";
            retryButton.className = `${SCRIPT_PREFIX}-retry`;
            retryButton.textContent = "↻";
            retryButton.title = "重新读取团队成员";
            retryButton.setAttribute("aria-label", "重新读取团队成员");
            retryButton.addEventListener("click", () => {
                state.forceRefresh = true;
                scheduleReconcile();
            });

            label.append(checkbox, labelText);
            controls.append(label, summary, retryButton);
        }

        if (tableContainer && controls.nextElementSibling !== tableContainer) {
            tableContainer.before(controls);
        }

        const checkbox = controls.querySelector('input[type="checkbox"]');
        if (checkbox && checkbox.checked !== state.enabled) {
            checkbox.checked = state.enabled;
        }

        return controls;
    }

    function restoreOriginalRows(tbody) {
        for (const row of tbody.querySelectorAll(SYNTHETIC_ROW_SELECTOR)) {
            row.remove();
        }
        for (const row of tbody.querySelectorAll(`tr[data-${SCRIPT_PREFIX}-hidden="1"]`)) {
            row.hidden = false;
            row.classList.remove(`${SCRIPT_PREFIX}-hidden-row`);
            delete row.dataset.vjtrcHidden;
        }
    }

    function currentContestNativeRows(tbody, contestId) {
        return Array.from(tbody.querySelectorAll(`tr:not([data-${SCRIPT_PREFIX}-row="1"])`))
            .filter((row) => !row.dataset.c || row.dataset.c === contestId);
    }

    function usernameFromRankRow(row) {
        const link = row.querySelector('td.team a[href^="/user/"]');
        return usernameFromHref(link?.getAttribute("href"));
    }

    function nicknameFromRankRow(row) {
        const teamCell = row.querySelector("td.team");
        const text = teamCell?.textContent?.trim().replace(/\s+/g, " ") || "";
        return text.match(/\(([^()]*)\)\s*$/)?.[1]?.trim() || "";
    }

    function filterNativeRows(tbody, contestId, excludedMemberKeys) {
        for (const row of tbody.querySelectorAll(`tr[data-${SCRIPT_PREFIX}-hidden="1"]`)) {
            row.hidden = false;
            row.classList.remove(`${SCRIPT_PREFIX}-hidden-row`);
            delete row.dataset.vjtrcHidden;
        }

        let hiddenCount = 0;
        for (const row of currentContestNativeRows(tbody, contestId)) {
            const username = usernameFromRankRow(row);
            const isExcludedMember = username && excludedMemberKeys.has(normalizeUsername(username));
            if (isExcludedMember) {
                row.hidden = true;
                row.classList.add(`${SCRIPT_PREFIX}-hidden-row`);
                row.dataset.vjtrcHidden = "1";
                hiddenCount += 1;
            }
        }
        return hiddenCount;
    }

    function representedRegularMemberKeys(tbody, contestId, regularMembers) {
        const regularMemberKeys = new Set(regularMembers.map((member) => member.key));
        const nicknameOwners = new Map();
        for (const member of regularMembers) {
            const nickname = normalizeDisplayName(member.nickname);
            if (!nickname) {
                continue;
            }
            if (nicknameOwners.has(nickname)) {
                nicknameOwners.set(nickname, null);
            } else {
                nicknameOwners.set(nickname, member.key);
            }
        }

        const representedKeys = new Set();
        for (const row of currentContestNativeRows(tbody, contestId)) {
            const username = usernameFromRankRow(row);
            const usernameKey = normalizeUsername(username);
            if (regularMemberKeys.has(usernameKey)) {
                representedKeys.add(usernameKey);
                continue;
            }

            const nicknameKey = normalizeDisplayName(nicknameFromRankRow(row));
            const memberKey = nicknameOwners.get(nicknameKey);
            if (memberKey) {
                representedKeys.add(memberKey);
            }
        }

        return representedKeys;
    }

    function createSyntheticRow(member, contestId, columnCount) {
        const row = document.createElement("tr");
        row.className = `this ${SCRIPT_PREFIX}-row`;
        row.dataset.vjtrcRow = "1";
        row.dataset.vjtrcUserKey = member.key;
        row.dataset.c = contestId;
        row.dataset.rankRowKey = `${SCRIPT_PREFIX}-${contestId}-${member.key}`;

        const rankCell = document.createElement("td");
        rankCell.className = "rank meta";
        rankCell.textContent = "-";

        const teamCell = document.createElement("td");
        teamCell.className = "team meta";

        const userLink = document.createElement("a");
        userLink.href = `/user/${encodeURIComponent(member.username)}`;
        userLink.textContent = member.username;
        teamCell.append(userLink);

        if (member.nickname && normalizeUsername(member.nickname) !== member.key) {
            teamCell.append(` (${member.nickname})`);
        }

        const status = document.createElement("small");
        status.className = `${SCRIPT_PREFIX}-status`;
        status.textContent = "未提交";
        teamCell.append(status);

        const scoreCell = document.createElement("td");
        scoreCell.className = "solved meta";
        scoreCell.textContent = "0";

        const penaltyCell = document.createElement("td");
        penaltyCell.className = "penalty meta";
        penaltyCell.textContent = "0";

        row.append(rankCell, teamCell, scoreCell, penaltyCell);
        for (let index = 4; index < columnCount; index += 1) {
            const problemCell = document.createElement("td");
            problemCell.className = "prob";
            row.append(problemCell);
        }

        return row;
    }

    function synchronizeRows(rankTable, members, contestId) {
        const tbody = rankTable.tBodies[0];
        const columnCount = rankTable.tHead?.rows[0]?.cells.length || 0;
        const regularMembers = members.filter((member) => member.isRegularMember);
        if (!tbody || columnCount < 4) {
            return { added: 0, hidden: 0, total: regularMembers.length };
        }

        const excludedMemberKeys = new Set(
            members.filter((member) => !member.isRegularMember).map((member) => member.key),
        );
        const hidden = filterNativeRows(tbody, contestId, excludedMemberKeys);
        const representedKeys = representedRegularMemberKeys(tbody, contestId, regularMembers);
        const missingMembers = regularMembers.filter((member) => !representedKeys.has(member.key));
        const missingKeys = new Set(missingMembers.map((member) => member.key));
        const syntheticRows = new Map(
            Array.from(tbody.querySelectorAll(SYNTHETIC_ROW_SELECTOR))
                .map((row) => [row.dataset.vjtrcUserKey, row]),
        );

        for (const [key, row] of syntheticRows) {
            if (!missingKeys.has(key) || row.cells.length !== columnCount) {
                row.remove();
                syntheticRows.delete(key);
            }
        }

        const fragment = document.createDocumentFragment();
        for (const member of missingMembers) {
            if (!syntheticRows.has(member.key)) {
                fragment.append(createSyntheticRow(member, contestId, columnCount));
            }
        }
        if (fragment.childNodes.length > 0) {
            tbody.append(fragment);
        }

        return { added: missingMembers.length, hidden, total: regularMembers.length };
    }

    async function reconcile() {
        const contestId = getContestId();
        const rankTable = document.querySelector("#contest-rank-table");
        const groupUrl = findGroupUrl();
        if (!contestId || !rankTable || !groupUrl) {
            return;
        }

        const controls = ensureControls(rankTable);
        const summary = controls.querySelector(`.${SCRIPT_PREFIX}-summary`);
        const tbody = rankTable.tBodies[0];
        if (!tbody) {
            setText(summary, "等待榜单加载");
            return;
        }

        if (!state.enabled) {
            restoreOriginalRows(tbody);
            setText(summary, "已关闭");
            return;
        }

        const requestGeneration = ++state.requestGeneration;
        const forceRefresh = state.forceRefresh;
        state.forceRefresh = false;
        if (forceRefresh || !hasFreshMemberCache(groupUrl)) {
            setText(summary, "正在读取团队成员");
        }

        try {
            const members = await loadMembers(groupUrl, forceRefresh);
            if (requestGeneration !== state.requestGeneration || contestId !== getContestId()) {
                return;
            }

            const result = synchronizeRows(rankTable, members, contestId);
            setText(summary, `未提交 ${result.added} / 成员 ${result.total}`);
        } catch (error) {
            if (requestGeneration !== state.requestGeneration) {
                return;
            }
            restoreOriginalRows(tbody);
            setText(summary, error instanceof Error ? error.message : "读取团队成员失败");
        }
    }

    function scheduleReconcile() {
        if (state.reconcileTimer !== null) {
            clearTimeout(state.reconcileTimer);
        }
        state.reconcileTimer = window.setTimeout(() => {
            state.reconcileTimer = null;
            void reconcile();
        }, RECONCILE_DELAY_MS);
    }

    function nodeContainsRankStructure(node) {
        if (!(node instanceof Element)) {
            return false;
        }
        return node.matches('#contest-rank-table, a[href^="/group/"]')
            || Boolean(node.querySelector('#contest-rank-table, a[href^="/group/"]'));
    }

    function isSyntheticRankNode(node) {
        return node instanceof Element
            && (node.matches(SYNTHETIC_ROW_SELECTOR) || Boolean(node.closest(SYNTHETIC_ROW_SELECTOR)));
    }

    function mutationNeedsReconcile(mutation) {
        const target = mutation.target instanceof Element
            ? mutation.target
            : mutation.target.parentElement;

        if (target?.closest?.(`.${SCRIPT_PREFIX}-controls, tr.${SCRIPT_PREFIX}-row`)) {
            return false;
        }

        if (target?.closest?.("#contest-rank-table")) {
            const changedElements = [...mutation.addedNodes, ...mutation.removedNodes]
                .filter((node) => node instanceof Element);
            return changedElements.length === 0
                || !changedElements.every(isSyntheticRankNode);
        }

        return [...mutation.addedNodes, ...mutation.removedNodes].some(nodeContainsRankStructure);
    }

    function start() {
        if (!getContestId()) {
            return;
        }

        state.observer = new MutationObserver((mutations) => {
            if (mutations.some(mutationNeedsReconcile)) {
                scheduleReconcile();
            }
        });
        state.observer.observe(document.body, { childList: true, subtree: true });

        window.addEventListener("hashchange", scheduleReconcile);
        window.addEventListener("popstate", scheduleReconcile);
        scheduleReconcile();
    }

    start();
})();
