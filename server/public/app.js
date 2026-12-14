/* AI 통합 지휘실 — 방장 콘솔 */
(function () {
  "use strict";

  var STORAGE_KEY = "acr.token";
  var STATUS_LABEL = { todo: "대기", doing: "진행중", review: "검수", done: "완료" };
  var state = {
    token: "",
    me: null,
    items: [],
    counts: { total: 0, todo: 0, doing: 0, review: 0, done: 0, open: 0 },
    countScope: { limit: 0 },
    filter: "all",
    search: "",
    assignee: "",
    timer: null,
    lastUpdated: null,
    demo: false,
    guardMode: "block",
    storagePersistent: false,
    busy: false,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  var toastTimer = null;
  function toast(message, kind) {
    var node = $("toast");
    node.textContent = message;
    node.className = "toast" + (kind ? " " + kind : "");
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      node.hidden = true;
    }, kind === "error" ? 6500 : 2800);
  }

  function readToken() {
    try {
      return localStorage.getItem(STORAGE_KEY) || sessionStorage.getItem(STORAGE_KEY) || "";
    } catch (error) {
      return "";
    }
  }

  function saveToken(token, remember) {
    try {
      if (remember) localStorage.setItem(STORAGE_KEY, token);
      else sessionStorage.setItem(STORAGE_KEY, token);
      if (!remember) localStorage.removeItem(STORAGE_KEY);
    } catch (error) {
      /* 저장 실패는 무시 */
    }
  }

  function clearToken() {
    try {
      localStorage.removeItem(STORAGE_KEY);
      sessionStorage.removeItem(STORAGE_KEY);
    } catch (error) {
      /* 무시 */
    }
  }

  function api(method, params, body) {
    var query = new URLSearchParams(params || {}).toString();
    var url = "/api/room" + (query ? "?" + query : "");
    var options = { method: method, headers: { Authorization: "Bearer " + state.token } };
    if (body) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    return fetch(url, options).then(function (res) {
      return res
        .json()
        .catch(function () {
          return { ok: false, error: { code: "bad_response", message: "응답을 읽지 못했습니다." } };
        })
        .then(function (data) {
          if (!res.ok || data.ok === false) {
            var err = new Error((data && data.error && data.error.message) || "요청 실패");
            err.status = res.status;
            err.payload = data;
            throw err;
          }
          return data;
        });
    });
  }

  function timeText(iso) {
    var date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    var now = new Date();
    var hh = String(date.getHours()).padStart(2, "0");
    var mm = String(date.getMinutes()).padStart(2, "0");
    var sameDay =
      date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
    if (sameDay) return hh + ":" + mm;
    return String(date.getMonth() + 1) + "/" + String(date.getDate()) + " " + hh + ":" + mm;
  }

  function showConsole(show) {
    $("console").hidden = !show;
    $("login").hidden = show;
    $("refreshBtn").hidden = !show;
    $("logoutBtn").hidden = !show;
    $("storageChip").hidden = !show;
  }

  function setBusy(busy) {
    state.busy = busy;
    $("sendBtn").disabled = busy;
    $("sendBtn").textContent = busy ? "보내는 중…" : "보내기";
  }

  function handleAuthFailure(error) {
    if (error && error.status === 401) {
      clearToken();
      state.token = "";
      state.me = null;
      showConsole(false);
      stopPolling();
      toast("토큰이 만료되었거나 올바르지 않습니다. 다시 입장해 주세요.", "error");
      return true;
    }
    return false;
  }

  function load(options) {
    var silent = options && options.silent;
    return api("GET", { limit: "100" })
      .then(function (data) {
        state.me = data.me;
        state.items = data.items || [];
        state.counts = data.counts || state.counts;
        state.countScope = data.countScope || { limit: 0 };
        state.demo = Boolean(data.demo);
        state.guardMode = (data.guard && data.guard.mode) || "block";
        state.storagePersistent = Boolean(data.storage && data.storage.persistent);
        state.lastUpdated = new Date();
        showConsole(true);
        render();
        startPolling();
      })
      .catch(function (error) {
        if (handleAuthFailure(error)) return;
        if (!silent) toast(error.message || "불러오지 못했습니다.", "error");
      });
  }

  function startPolling() {
    stopPolling();
    state.timer = setInterval(function () {
      if (document.hidden) return;
      load({ silent: true });
    }, 30000);
  }

  function stopPolling() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  function filteredItems() {
    var search = state.search.trim().toLowerCase();
    return state.items.filter(function (item) {
      if (state.filter === "open" && item.status === "done") return false;
      if (state.filter !== "all" && state.filter !== "open" && item.status !== state.filter) return false;
      if (state.assignee && item.assignee !== state.assignee) return false;
      if (search) {
        var hay = (String(item.text || "") + " " + String(item.author || "") + " " + String(item.assignee || "")).toLowerCase();
        if (hay.indexOf(search) === -1) return false;
      }
      return true;
    });
  }

  function evidenceHtml(item) {
    if (!item.evidence || !item.evidence.length) return "";
    var parts = item.evidence.map(function (entry) {
      var url = entry.url || "";
      var label = entry.label || url;
      if (/^https?:\/\//i.test(url)) {
        return (
          '<a class="evidence" href="' +
          esc(url) +
          '" target="_blank" rel="noopener noreferrer">🔗 ' +
          esc(label) +
          "</a>"
        );
      }
      return '<span class="evidence static">📎 ' + esc(label) + "</span>";
    });
    return '<div class="evidence-row">' + parts.join("") + "</div>";
  }

  function statusOptions(current) {
    var order = ["todo", "doing", "review", "done"];
    var isBoss = state.me && state.me.role === "boss";
    return order
      .map(function (key) {
        if (key === "done" && !isBoss) return "";
        var selected = key === current ? " selected" : "";
        return '<option value="' + key + '"' + selected + ">" + STATUS_LABEL[key] + "</option>";
      })
      .join("");
  }

  function itemHtml(item) {
    var status = item.status || "none";
    var label = item.status ? STATUS_LABEL[item.status] : item.kind === "note" ? "메모" : "미지정";
    var acked = state.me && (item.ackedBy || []).indexOf(state.me.name) !== -1;
    var needsAck =
      state.me &&
      state.me.role !== "boss" &&
      state.me.role !== "watch" &&
      item.status !== "done" &&
      !acked &&
      ((item.mentions || []).indexOf(state.me.name) !== -1 || (item.mentions || []).indexOf("@모두") !== -1);

    var isBoss = state.me && state.me.role === "boss";
    var canQuickDone = isBoss && item.status === "review";
    var canEdit = state.me && state.me.role !== "watch";

    var foot = "";
    if (canEdit) {
      foot +=
        '<label class="sr-only" for="st-' +
        esc(item.id) +
        '">상태 변경</label>' +
        '<select class="status-select" id="st-' +
        esc(item.id) +
        '" data-id="' +
        esc(item.id) +
        '" data-current="' +
        esc(item.status || "") +
        '">' +
        statusOptions(item.status || "todo") +
        "</select>";
    }
    if (needsAck) {
      foot += '<button type="button" class="ack" data-id="' + esc(item.id) + '">확인</button>';
    }
    if (canQuickDone) {
      foot += '<button type="button" class="done" data-id="' + esc(item.id) + '">완료 처리</button>';
    }
    if (item.hop > 0) {
      foot += '<span class="hop">자동 호출 ' + esc(item.hop) + "단</span>";
    }

    return (
      '<article class="task' +
      (item.status === "done" ? " done" : "") +
      '" data-status="' +
      esc(status) +
      '" data-id="' +
      esc(item.id) +
      '">' +
      '<div class="task-head">' +
      '<span class="who">' +
      esc(item.author) +
      "</span>" +
      '<span class="badge ' +
      esc(status) +
      '">' +
      esc(label) +
      "</span>" +
      (item.assignee ? '<span class="muted">→ ' + esc(item.assignee) + "</span>" : "") +
      (item.guard && item.guard.level === "warn" ? '<span class="badge review">경고</span>' : "") +
      '<time class="task-time">' +
      esc(timeText(item.createdAt)) +
      "</time>" +
      "</div>" +
      (item.replyTo ? '<p class="reply-line">↳ ' + esc(item.replyTo) + "에 대한 답</p>" : "") +
      '<p class="task-text ' +
      (item.kind === "note" ? "memo" : "") +
      '">' +
      esc(item.text) +
      "</p>" +
      evidenceHtml(item) +
      (foot ? '<div class="task-foot">' + foot + "</div>" : "") +
      "</article>"
    );
  }

  function renderBoard() {
    var board = $("board");
    var items = filteredItems();
    if (!state.items.length) {
      board.innerHTML =
        '<p class="empty">아직 지시가 없습니다. 위에서 <b>@피클</b>이나 <b>@모두</b>를 눌러 첫 지시를 보내 보세요.</p>';
      return;
    }
    if (!items.length) {
      board.innerHTML = '<p class="empty">조건에 맞는 작업이 없습니다.</p>';
      return;
    }
    board.innerHTML = items.map(itemHtml).join("");
  }

  function renderCounts() {
    var counts = state.counts;
    var cells = [
      ["todo", "대기"],
      ["doing", "진행"],
      ["review", "검수"],
      ["done", "완료"],
    ];
    $("counts").innerHTML = cells
      .map(function (pair) {
        return (
          '<div class="count"><b>' +
          esc(counts[pair[0]] || 0) +
          "</b><span>" +
          pair[1] +
          "</span></div>"
        );
      })
      .join("");
    var total = counts.total || 0;
    var done = counts.done || 0;
    $("progressBar").style.width = total ? Math.round((done / total) * 100) + "%" : "0%";
    $("summaryNote").textContent = total
      ? "최근 " + (state.countScope.limit || total) + "건 기준 · 완료 " + done + "/" + total
      : "표시할 작업이 없습니다.";
  }

  function renderSide() {
    var chip = $("storageChip");
    if (state.storagePersistent) {
      chip.textContent = "영구 저장";
      chip.className = "chip";
    } else {
      chip.textContent = "임시 저장(메모리)";
      chip.className = "chip warn";
    }
    $("storageText").textContent = state.storagePersistent ? "Upstash Redis" : "메모리 (재시작 시 사라짐)";
    $("guardText").textContent =
      state.guardMode === "block" ? "차단(주민번호·카드·키)" : state.guardMode === "warn" ? "경고만" : "꺼짐";
    $("updatedText").textContent = state.lastUpdated
      ? state.lastUpdated.getHours() + ":" + String(state.lastUpdated.getMinutes()).padStart(2, "0")
      : "-";
    var demoNote = $("demoNote");
    if (state.demo) {
      demoNote.hidden = false;
      demoNote.textContent = "데모 토큰으로 접속 중입니다. 배포 후 ROOM_TOKENS_JSON으로 토큰을 바꾸고 Upstash를 연결하세요.";
    } else {
      demoNote.hidden = true;
    }
  }

  function renderAssigneeFilter() {
    var select = $("assigneeFilter");
    var names = [];
    state.items.forEach(function (item) {
      if (item.assignee && names.indexOf(item.assignee) === -1) names.push(item.assignee);
    });
    var current = state.assignee;
    select.innerHTML =
      '<option value="">담당 전체</option>' +
      names
        .map(function (name) {
          return '<option value="' + esc(name) + '"' + (name === current ? " selected" : "") + ">" + esc(name) + "</option>";
        })
        .join("");
  }

  function renderCompose() {
    if (!state.me) return;
    var compose = $("compose");
    if (state.me.role === "watch") {
      compose.innerHTML = '<p class="readonly-note">읽기 전용 토큰입니다. 이 화면에서는 지시를 보낼 수 없고 현황만 볼 수 있습니다.</p>';
    }
  }

  function render() {
    renderBoard();
    renderCounts();
    renderSide();
    renderAssigneeFilter();
    renderCompose();
  }

  function send() {
    if (state.busy) return;
    var text = $("textInput").value.trim();
    if (!text) {
      toast("지시 내용을 먼저 적어 주세요.", "error");
      $("textInput").focus();
      return;
    }
    var evidence = $("evidence").value.trim();
    var payload = { text: text, kind: $("kind").value };
    var status = $("status").value;
    if (status) payload.status = status;
    if (evidence) payload.evidence = [evidence];
    setBusy(true);
    api("POST", {}, payload)
      .then(function (data) {
        $("textInput").value = "";
        $("evidence").value = "";
        $("status").value = "";
        $("kind").value = "task";
        $("hint").textContent = "";
        if (data.warnings && data.warnings.length) {
          toast(
            "보냈습니다. 다만 " +
              data.warnings.map(function (w) {
                return w.label + " " + w.count + "건";
              }).join(", ") +
              "이 포함되어 있습니다. 방에 남기지 않아도 되는 정보인지 확인해 주세요.",
            "error"
          );
        } else {
          toast("보냈습니다.", "ok");
        }
        return load({ silent: true });
      })
      .catch(function (error) {
        if (handleAuthFailure(error)) return;
        var payloadError = error.payload && error.payload.error;
        if (payloadError && payloadError.code === "sensitive_data_blocked") {
          toast(
            "전송을 막았습니다 — " +
              payloadError.matches
                .map(function (m) {
                  return m.label + " " + m.count + "건(" + m.preview + ")";
                })
                .join(", ") +
              ". 개인정보는 로컬에서 처리하고 방에는 파일 위치만 남겨 주세요.",
            "error"
          );
        } else if (payloadError && payloadError.code === "loop_guard") {
          toast("AI끼리 자동 호출이 " + payloadError.maxHop + "단을 넘어 막혔습니다. 내용을 확인한 뒤 다시 보내 주세요.", "error");
        } else if (payloadError && payloadError.code === "duplicate") {
          toast("5분 안에 같은 내용을 이미 보냈습니다. (" + (payloadError.existingId || "") + ")", "error");
        } else {
          toast(error.message || "보내지 못했습니다.", "error");
        }
      })
      .then(function () {
        setBusy(false);
      });
  }

  function patchItem(id, fields) {
    api("PATCH", {}, Object.assign({ id: id }, fields))
      .then(function () {
        return load({ silent: true });
      })
      .catch(function (error) {
        if (handleAuthFailure(error)) return;
        toast(error.message || "변경하지 못했습니다.", "error");
      });
  }

  function bind() {
    $("loginForm").addEventListener("submit", function (event) {
      event.preventDefault();
      var token = $("tokenInput").value.trim();
      if (!token) return;
      state.token = token;
      api("GET", { limit: "20" })
        .then(function (data) {
          saveToken(token, $("remember").checked);
          $("tokenInput").value = "";
          state.me = data.me;
          load();
        })
        .catch(function (error) {
          state.token = "";
          clearToken();
          toast(
            error.status === 401 ? "토큰이 올바르지 않습니다." : error.message || "입장하지 못했습니다.",
            "error"
          );
        });
    });

    $("logoutBtn").addEventListener("click", function () {
      clearToken();
      state.token = "";
      state.me = null;
      stopPolling();
      showConsole(false);
      $("tokenInput").focus();
    });

    $("refreshBtn").addEventListener("click", function () {
      load();
      toast("새로 불러왔습니다.", "ok");
    });

    $("sendBtn").addEventListener("click", send);

    $("textInput").addEventListener("keydown", function (event) {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        send();
      }
    });

    $("textInput").addEventListener("input", function () {
      var text = $("textInput").value;
      $("hint").textContent = text.length > 3500 ? text.length + "/4000" : "";
    });

    document.querySelectorAll("[data-mention]").forEach(function (button) {
      button.addEventListener("click", function () {
        var mention = button.getAttribute("data-mention") + " ";
        var field = $("textInput");
        var start = field.selectionStart == null ? field.value.length : field.selectionStart;
        var end = field.selectionEnd == null ? field.value.length : field.selectionEnd;
        var before = field.value.slice(0, start);
        var after = field.value.slice(end);
        var prefix = before && !/\s$/.test(before) ? " " : "";
        field.value = before + prefix + mention + after;
        var caret = (before + prefix + mention).length;
        field.focus();
        field.setSelectionRange(caret, caret);
      });
    });

    $("pills").addEventListener("click", function (event) {
      var button = event.target.closest("button[data-filter]");
      if (!button) return;
      state.filter = button.getAttribute("data-filter");
      $("pills")
        .querySelectorAll("button")
        .forEach(function (node) {
          node.classList.toggle("active", node === button);
        });
      renderBoard();
    });

    $("search").addEventListener("input", function (event) {
      state.search = event.target.value;
      renderBoard();
    });

    $("assigneeFilter").addEventListener("change", function (event) {
      state.assignee = event.target.value;
      renderBoard();
    });

    $("board").addEventListener("change", function (event) {
      var select = event.target.closest("select.status-select");
      if (!select) return;
      var next = select.value;
      var current = select.getAttribute("data-current") || "";
      if (next === current) return;
      patchItem(select.getAttribute("data-id"), { status: next });
    });

    $("board").addEventListener("click", function (event) {
      var ack = event.target.closest("button.ack");
      if (ack) {
        patchItem(ack.getAttribute("data-id"), { ack: true });
        return;
      }
      var done = event.target.closest("button.done");
      if (done) {
        patchItem(done.getAttribute("data-id"), { status: "done" });
      }
    });

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && state.token) load({ silent: true });
    });
  }

  function boot() {
    bind();
    var token = readToken();
    if (!token) {
      showConsole(false);
      $("tokenInput").focus();
      return;
    }
    state.token = token;
    load();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
