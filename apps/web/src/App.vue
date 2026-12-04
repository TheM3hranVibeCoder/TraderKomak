<script setup lang="ts">
import { onMounted, onBeforeUnmount, watch, computed, ref } from "vue";
import { useMarketStore } from "@/stores/market";
import { useThemeStore } from "@/stores/theme";
import { useWatchlistStore } from "@/stores/watchlist";
import { useChatStore } from "@/stores/chat";
import { useAuthStore } from "@/stores/auth";
import { startCloudSync } from "@/services/cloudSync";
import { wasAuthOnDevice, authInFlight } from "@/stores/auth";
import { startMemberPresence, stopMemberPresence } from "@/services/presence";
import { useNewsStore } from "@/stores/news";
import NewsPanel from "@/components/NewsPanel.vue";
import TopToolbar from "@/components/TopToolbar.vue";
import ChartPane from "@/components/ChartPane.vue";
import WatchlistPanel from "@/components/WatchlistPanel.vue";
import ChatPanel from "@/components/ChatPanel.vue";
import DrawingToolbar from "@/components/DrawingToolbar.vue";
import LandingPage from "@/components/LandingPage.vue";
import AuthModal from "@/components/AuthModal.vue";
import BannedPage from "@/components/BannedPage.vue";
import UserPopups from "@/components/UserPopups.vue";
import TelegramWelcome from "@/components/TelegramWelcome.vue";
import type { Timeframe } from "@traderkomak/shared";

const market = useMarketStore();
const theme = useThemeStore();
const watchlist = useWatchlistStore();
const chat = useChatStore();
const news = useNewsStore();
const auth = useAuthStore();

// Gate: charts only for signed-in users with a username picked. While the
// session is still restoring we optimistically let returning users in
// (flag survives on the device) so a refresh never flashes the landing —
// guests (no flag) get the landing instantly, nothing leaks.

// Phone: the drawing-tools column and the watchlist/chat/news rail start
// collapsed so the chart gets the full width; the edge arrows toggle them.
// Both states PERSIST (with the panels' own open state) so a refresh
// restores exactly what was on screen instead of hanging an orphan panel
// next to a collapsed rail.
const isPhone = ref(false);
const RAIL_KEY = "tk-rail-open";
const TOOLS_KEY = "tk-tools-open";
// Default OPEN on desktop (the toolbar has always been visible there);
// phones still start collapsed via onResize() below.
const toolsOpen = ref(localStorage.getItem(TOOLS_KEY) !== "0");
/** Masks LWC's resize re-render with a brief fade so the price scale
 *  doesn't visibly shift/shake. */
const chartResizing = ref(false);
function toggleTools(): void {
  chartResizing.value = true;
  toolsOpen.value = !toolsOpen.value;
  // The resize (ResizeObserver) fires on the next microtask/layout pass;
  // wait two frames so the re-render completes while invisible, then fade in.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      setTimeout(() => { chartResizing.value = false; }, 60);
    });
  });
}
const railOpen = ref(
  localStorage.getItem(RAIL_KEY) === "1" ||
  chat.open || watchlist.isOpen || news.open
);
watch([toolsOpen, railOpen], ([t, r]) => {
  try {
    localStorage.setItem(TOOLS_KEY, t ? "1" : "0");
    localStorage.setItem(RAIL_KEY, r ? "1" : "0");
  } catch {}
});
function onResize(): void {
  const phone = window.innerWidth <= 640;
  if (phone && !isPhone.value) {
    // Entering phone width collapses the columns — unless a panel is open
    // (restoring its rail too), so nothing is left hanging.
    if (!(chat.open || watchlist.isOpen || news.open)) {
      toolsOpen.value = false;
      railOpen.value = false;
    }
  }
  isPhone.value = phone;
}
onMounted(() => {
  onResize();
  window.addEventListener("resize", onResize);
  // Already signed in when this mounts (e.g. a remount after a deploy or
  // HMR): the auth watch further down only fires on CHANGES, so kick the
  // presence off right away — otherwise the member list shows nobody online.
  if (auth.status === "ready" && auth.profile?.username && auth.userId) {
    startMemberPresence(auth.userId, auth.profile.username);
  }
  // Server-down watchdog (see the popup state below): a SLOW first load is
  // not a failure — on flaky links the TLS handshake + first snapshot can
  // take well over 10s while the server is perfectly fine. Instead of one
  // fixed timer, poll and wait for real evidence: failing dials (status
  // flips to "reconnecting" before the session ever connected and stays
  // unconnected) or a very generous no-connection window.
  const mountedAt = Date.now();
  downTimer = setInterval(() => {
    const stop = (): void => {
      if (downTimer) clearInterval(downTimer);
      downTimer = undefined;
    };
    if (everConnected.value || sessionStorage.getItem("tk-down-popup-dismissed")) {
      stop();
      return;
    }
    const failing = firstFailureAt !== 0 && Date.now() - firstFailureAt >= FAILED_FOR_MS;
    if (failing || Date.now() - mountedAt >= NEVER_CONNECTED_MS) {
      serverDownPopup.value = true;
      stop();
    }
  }, 2_000);
});
/** Watchdog handle (cleared on unmount / once the popup state settles). */
let downTimer: ReturnType<typeof setInterval> | undefined;

/** Collapsing the rail on phones must also close whichever panel is open,
 *  otherwise it would hang there over the chart with its rail gone. */
function toggleRail(): void {
  railOpen.value = !railOpen.value;
  if (!railOpen.value) {
    watchlist.isOpen = false;
    chat.setOpen(false);
    news.setOpen(false);
  }
}

// ── Fullscreen chart mode (TradingView-style) ────────────────────────────
// Hides the header and the whole right side (rail + watchlist/chat/news)
// so the chart fills the viewport; only the drawing toolbar (and its
// collapse tab) stay. Uses the native Fullscreen API where supported
// (desktop + Android — ESC then works out of the box) and falls back to a
// CSS-only mode elsewhere (iOS Safari), where our own ESC listener and the
// floating exit button take over.
const chartFullscreen = ref(false);
/** Touch devices have no ESC key — they get the floating exit button in
 *  fullscreen; desktops (fine pointer) exit with ESC alone. */
const touchDevice = window.matchMedia("(pointer: coarse)").matches;
const showFsHint = ref(false);
/** The "press ESC" hint appears on the FIRST fullscreen entry per page load. */
let fsHintShown = false;
let fsHintTimer: ReturnType<typeof setTimeout> | undefined;

function enterChartFullscreen(): void {
  chartFullscreen.value = true;
  // The drawing toolbar is the one thing that stays — make sure it is open
  // (the tab can still collapse it from inside fullscreen).
  toolsOpen.value = true;
  // The right rail disappears, so its panels must go with it — nothing may
  // hang orphaned over the chart.
  railOpen.value = false;
  watchlist.isOpen = false;
  chat.setOpen(false);
  news.setOpen(false);
  if (document.fullscreenEnabled) {
    document.documentElement.requestFullscreen().catch(() => {});
  }
  if (!fsHintShown) {
    fsHintShown = true;
    showFsHint.value = true;
    if (fsHintTimer) clearTimeout(fsHintTimer);
    fsHintTimer = setTimeout(() => (showFsHint.value = false), 4500);
  }
}

function exitChartFullscreen(): void {
  chartFullscreen.value = false;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

function toggleChartFullscreen(): void {
  if (chartFullscreen.value) exitChartFullscreen();
  else enterChartFullscreen();
}

// Native fullscreen can also end without us (ESC, Android back gesture) —
// stay in sync so the layout never stays stuck hidden.
function onFsChange(): void {
  if (!document.fullscreenElement && chartFullscreen.value) chartFullscreen.value = false;
}
function onFsKeydown(e: KeyboardEvent): void {
  if (e.key === "Escape" && chartFullscreen.value) exitChartFullscreen();
}
onMounted(() => {
  document.addEventListener("fullscreenchange", onFsChange);
  window.addEventListener("keydown", onFsKeydown);
});
onBeforeUnmount(() => {
  document.removeEventListener("fullscreenchange", onFsChange);
  window.removeEventListener("keydown", onFsKeydown);
  if (fsHintTimer) clearTimeout(fsHintTimer);
});
onBeforeUnmount(() => {
  window.removeEventListener("resize", onResize);
  if (downTimer) clearInterval(downTimer);
});
const gate = computed(() => auth.status !== "ready");
/** OAuth just redirected back — show a neutral splash while the session +
 *  profile are confirmed (never the chart: the user may still be new). */
const oauthReturning = computed(() => auth.status === "loading" && authInFlight());
/** Returning user with a session still being restored: show the splash,
 *  never the landing — otherwise they'd hit "Sign in with Google", Google
 *  would silently resume the existing session, and the landing would look
 *  like a pointless roadblock. The flag flips off if the session turns out
 *  to be gone (expired sliding window / signed out elsewhere). */
const wasAuthFlag = ref(wasAuthOnDevice());
watch(
  () => auth.status,
  (s) => {
    if (s === "guest") wasAuthFlag.value = false;
  }
);
const optimisticAuth = computed(() => wasAuthFlag.value && auth.status === "loading");

// Signed-in identity drives the chat nickname; re-join when it lands.
watch(
  () => [auth.status, auth.profile?.username] as const,
  ([s, uname]) => {
    if (s === "ready" && uname) {
      if (chat.nick !== uname) chat.setNick(uname);
      // Server-less online list: every signed-in client marks itself present
      // in Supabase, so the admin panel shows who is online even when the
      // market server (chat WebSocket) is not running.
      if (auth.userId) startMemberPresence(auth.userId, uname);
    } else if (s === "needs-username") {
      auth.authModalOpen = true;
    } else if (s === "guest") {
      stopMemberPresence();
    }
  }
);

// The right column shows one panel at a time
watch(
  () => chat.open,
  (open) => {
    if (open && watchlist.isOpen) watchlist.isOpen = false;
    if (open && news.open) news.setOpen(false);
  }
);
watch(
  () => watchlist.isOpen,
  (open) => {
    if (open && chat.open) chat.setOpen(false);
    if (open && news.open) news.setOpen(false);
  }
);
watch(
  () => news.open,
  (open) => {
    if (open && chat.open) chat.setOpen(false);
    if (open && watchlist.isOpen) watchlist.isOpen = false;
  }
);

// ── Server-down popup: when the market server is unreachable, surface the
// Telegram channel (free self-hosted Windows app) instead of a silent chart.
// Triggered by real evidence of failure, never by a slow first load: dials
// that FAILED (socket dropped before the session ever connected) and stayed
// failing for FAILED_FOR_MS, or no connection at all after
// NEVER_CONNECTED_MS (hung sockets that never fire close).
const everConnected = ref(false);
const serverDownPopup = ref(false);
/** When the first failed dial happened (0 = none). "reconnecting" before the
 *  session ever connected means the socket keeps dropping — the server is
 *  down/unreachable — as opposed to a dial still in progress ("connecting"),
 *  which is just slow. */
let firstFailureAt = 0;
const FAILED_FOR_MS = 15_000;
const NEVER_CONNECTED_MS = 35_000;
watch(
  () => market.status,
  (s) => {
    if (s === "connected") {
      everConnected.value = true;
      serverDownPopup.value = false;
      firstFailureAt = 0;
    } else if (!everConnected.value && firstFailureAt === 0 && s === "reconnecting") {
      firstFailureAt = Date.now();
    }
  }
);
function dismissServerDownPopup(): void {
  serverDownPopup.value = false;
  try { sessionStorage.setItem("tk-down-popup-dismissed", "1"); } catch {}
}
function openTelegramChannel(): void {
  window.open("https://t.me/TraderKomak_ir", "_blank", "noopener");
}

function toggleChat(): void {
  chat.setOpen(!chat.open);
}

function toggleNews(): void {
  news.setOpen(!news.open);
}

onMounted(() => {
  void theme.theme;
  void auth.init();
  startCloudSync();
  // Only connect market data once the gate lets the user in.
  watch(gate, (blocked, was) => {
    if (!blocked) market.init();
    else if (was === false) market.destroy();
  }, { immediate: true });
});

onBeforeUnmount(() => {
  market.destroy();
  chat.leave();
});

function onInstrumentChange(next: string): void {
  void market.setInstrument(next);
}

function onTimeframeChange(next: Timeframe): void {
  void market.setTimeframe(next);
}
</script>

<template>
  <div class="app" :data-theme="theme.theme">
    <h1 class="sr-only">TraderKomak — live forex and crypto charting platform</h1>
    <div v-if="oauthReturning || optimisticAuth" class="boot-splash" aria-hidden="true">
      <img src="/favicon.png" alt="" width="72" height="72" />
    </div>
    <LandingPage v-else-if="gate" />
    <AuthModal v-if="auth.authModalOpen" />
    <BannedPage v-if="chat.banned" />
    <UserPopups />
    <!-- One-time Telegram welcome after an interactive Google sign-in -->
    <TelegramWelcome />
    <!-- Server-down popup: Telegram channel push (free self-hosted app) -->
    <div v-if="serverDownPopup" class="server-down-pop" role="dialog" aria-modal="true" aria-label="Server unavailable">
      <button class="sdp-close" type="button" aria-label="Close" @click="dismissServerDownPopup">✕</button>
      <img src="/favicon.png" alt="" width="56" height="56" />
      <h2>Server temporarily unavailable</h2>
      <p class="sdp-fa" dir="rtl">سرور موقتاً در دسترس نیست</p>
      <p class="sdp-text">
        Get the <b>FREE self-hosted TraderKomak app for Windows</b> from our
        Telegram channel — and keep the charts running on your own PC!
      </p>
      <a class="sdp-tg" href="https://t.me/TraderKomak_ir" target="_blank" rel="noopener" @click="dismissServerDownPopup">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
          <path d="M21.9 4.6c.2-1-.7-1.7-1.6-1.4L2.7 9.9c-1 .4-1 1.9.1 2.2l4.6 1.4 1.8 5.6c.3.9 1.4 1.1 2 .4l2.6-2.7 4.5 3.3c.8.6 1.9.2 2.1-.8l2.5-14.7z" transform="scale(.92) translate(1 1)"/>
        </svg>
        Join our Telegram channel
      </a>
      <button class="sdp-continue" type="button" @click="dismissServerDownPopup">Continue to the site</button>
    </div>
    <template v-if="!gate">
    <TopToolbar
      v-if="!chartFullscreen"
      :instrument="market.instrument"
      :timeframe="market.timeframe"
      :fullscreen="chartFullscreen"
      @update:instrument="onInstrumentChange"
      @update:timeframe="onTimeframeChange"
      @toggle-fullscreen="toggleChartFullscreen"
    />
    <main class="main" :class="{ 'tools-open': toolsOpen, 'rail-open': railOpen }">
      <!-- Drawing-toolbar collapse tab: rides the toolbar's lower edge
           (20% up from the bottom) in every mode — desktop, phone and
           fullscreen chart. Click to hide the tools, click again to show. -->
      <button
        class="tools-tab"
        type="button"
        :aria-label="toolsOpen ? 'Hide drawing tools' : 'Show drawing tools'"
        :title="toolsOpen ? 'Hide drawing tools' : 'Show drawing tools'"
        @click="toggleTools()"
      >
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path :d="toolsOpen ? 'M14 6l-6 6 6 6' : 'M10 6l6 6-6 6'" />
        </svg>
      </button>
      <!-- Rail open/close tab (phone): mirrors the tools-tab on the right
           edge — same size, same 20%-up-from-bottom position. -->
      <button
        v-if="isPhone && !chartFullscreen"
        class="rail-tab"
        type="button"
        :aria-label="railOpen ? 'Hide panels' : 'Show watchlist / chat / news'"
        @click="toggleRail"
      >
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path :d="railOpen ? 'M10 6l6 6-6 6' : 'M14 6l-6 6 6 6'" />
        </svg>
      </button>
      <DrawingToolbar />
      <ChartPane :class="{ 'chart-resizing': chartResizing }" :candles="market.candles" :is-loading="market.isLoading" :error="market.error" :instrument="market.instrument" />
      <WatchlistPanel />
      <ChatPanel />
      <NewsPanel />
      <!-- Right rail: watchlist (top half) + live chat (bottom half) —
           hidden entirely in fullscreen chart mode -->
      <nav v-if="!chartFullscreen" class="right-rail" aria-label="Panels">
        <button
          class="rail-half"
          :class="{ active: watchlist.isOpen }"
          @click="watchlist.toggle()"
          :title="watchlist.isOpen ? 'Close watchlist' : 'Open watchlist'"
          aria-label="Toggle watchlist"
        >
          <span class="rail-lines">
            <span></span><span></span><span></span>
          </span>
        </button>
        <button
          class="rail-half"
          :class="{ active: chat.open }"
          @click="toggleChat"
          :title="chat.open ? 'Close live chat' : chat.unread > 0 ? `${chat.unread} new messages — open live chat` : 'Open live chat'"
          aria-label="Toggle live chat"
        >
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 12a8 8 0 0 1-8 8H5.5a1.5 1.5 0 0 1-1.06-2.56l1.2-1.2A8 8 0 1 1 21 12z" />
            <path d="M8.5 10.5h7M8.5 13.5h4.5" />
          </svg>
          <span v-if="chat.unread > 0 && !chat.open" class="unread-badge">{{ chat.unread > 99 ? '99+' : chat.unread }}</span>
        </button>
        <button
          class="rail-half news"
          :class="{ active: news.open, alarm: news.alarmActive, medalarm: !news.alarmActive && news.medAlarmActive }"
          @click="toggleNews"
          :title="news.alarmActive ? `High impact news in ${news.alarmLabel}` : news.medAlarmActive ? `Medium impact news in ${news.medAlarmLabel}` : 'Economic news calendar'"
          aria-label="Toggle economic news"
        >
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 8v4l2.5 2.5" />
            <circle cx="12" cy="12" r="9" />
          </svg>
          <span v-if="news.alarmActive" class="alarm-badge">{{ news.alarmLabel }}</span>
          <span v-else-if="news.medAlarmActive" class="alarm-badge med">{{ news.medAlarmLabel }}</span>
        </button>
      </nav>
    </main>
    <!-- Fullscreen chart affordances: the one-time ESC hint toast at the
         top middle of the chart, plus a floating exit button that only
         exists on touch devices (phones/tablets have no ESC key). -->
    <Transition name="fs-hint">
      <div v-if="showFsHint" class="fs-hint" role="status">To exit fullscreen press ESC</div>
    </Transition>
    <button
      v-if="chartFullscreen && (isPhone || touchDevice)"
      class="fs-exit"
      type="button"
      title="Exit fullscreen (ESC)"
      aria-label="Exit fullscreen"
      @click="exitChartFullscreen"
    >
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5" />
      </svg>
    </button>
    </template>
    <footer class="sr-only">TraderKomak — traderkomak.ir</footer>
  </div>
</template>

<style scoped>
.boot-splash {
  position: fixed;
  inset: 0;
  z-index: 400;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(160deg, #f2f6ff 0%, #e9efff 45%, #f4effe 100%);
}
.boot-splash img { animation: boot-pulse 1.1s ease-in-out infinite; }
@keyframes boot-pulse {
  0%, 100% { opacity: 0.55; transform: scale(0.96); }
  50% { opacity: 1; transform: scale(1); }
}
/* Drawing-toolbar collapse now works on EVERY screen size (the tools-tab
   below toggles it). The column is an OVERLAY that slides on the compositor
   (transform only), exactly like the phone watchlist drawer: animating its
   WIDTH reflowed the chart on every frame, and every chart resize is a full
   re-render of the whole chart — on a laptop without a graphics card the
   chart visibly shook for the length of the slide. The chart's space is now
   reclaimed in ONE instant step, so the library resizes once per toggle and
   the slide itself touches no layout. */
/* ── Drawing toolbar: overlay slide + instant chart resize ─────────────
   Professional layout (TradingView-style): the toolbar is a GPU-composited
   overlay that slides in/out, and the chart resizes in ONE clean step when
   the toggle happens — never during the slide. Two reasons this is the
   right call:
     1. LWC's resize() is a full synchronous re-render. Calling it every
        frame during a 420ms slide = ~17 re-renders on a software-rendered
        laptop → the chart visibly shakes / the canvas and its container
        desync into a visible gap. Coalescing only masks it (fewer, bigger
        jumps). There is no way to animate LWC's internal canvas size
        smoothly on a no-GPU machine — the canvas must snap.
     2. The slide itself is compositor-only (transform), so it stays 60fps
        regardless of GPU. The chart snaps cleanly once at the start of the
        toggle; the toolbar then slides into the space that's already free.
   The chart's space is reclaimed with an INSTANT margin-left (transition:
   none) so the library resizes exactly once per toggle. */
.main :deep(.drawing-toolbar) {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  z-index: 60;
  width: 42px;
  min-width: 42px;
  overflow: hidden;
  transition: transform 320ms cubic-bezier(0.32, 0.72, 0, 1),
              border-color 300ms cubic-bezier(0.4, 0, 0.2, 1);
  will-change: transform;
  pointer-events: auto;
  transform: translateX(0);
}
.main:not(.tools-open) :deep(.drawing-toolbar) {
  transform: translateX(-100%);
  pointer-events: none;
  border-right-color: transparent;
}
/* The chart resizes in ONE clean snap (margin-left jumps instantly,
   transition:none) so LWC re-renders exactly once per toggle. The re-render
   is masked by a brief opacity fade on .chart-pane (see .chart-resizing)
   so the price scale never visibly shifts or shakes. */
.main .chart-pane {
  margin-left: 0;
  /* margin-left deliberately NOT in the transition list → instant snap */
}
.main.tools-open .chart-pane {
  margin-left: 42px;
}
/* Mask LWC's resize re-render: hide the chart's contents (canvases +
   overlays) while it resizes so the price scale doesn't visibly shift or
   shake. The .chart-pane keeps its own background, so there is no white
   flash — just a brief moment of the chart background, then the freshly
   re-rendered chart. */
.chart-pane.chart-resizing > * {
  visibility: hidden;
}
/* Open/close tab riding the toolbar's lower edge — sits 20% up from the
   bottom of the chart area. Toolbar open → arrow points left (collapse);
   collapsed → tab hugs the screen edge, arrow points right (expand). */
.tools-tab {
  position: absolute;
  bottom: 20%;
  left: 42px;
  z-index: 70;
  width: 22px;
  height: 46px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border);
  border-left: none;
  border-radius: 0 10px 10px 0;
  background: var(--bg-panel-solid);
  color: var(--text-muted);
  cursor: pointer;
  padding: 0;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.25);
  transition: left 320ms cubic-bezier(0.32, 0.72, 0, 1), color 150ms;
}
.main:not(.tools-open) .tools-tab { left: 0; }
.tools-tab:hover { color: var(--text); }
/* Right-side twin of the tools-tab (phone): toggles the watchlist/chat/
   news rail, rides its edge at the same 20%-up-from-bottom height. */
.rail-tab {
  position: absolute;
  bottom: 20%;
  right: 0;
  z-index: 70;
  width: 22px;
  height: 46px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border);
  border-right: none;
  border-radius: 10px 0 0 10px;
  background: var(--bg-panel-solid);
  color: var(--text-muted);
  cursor: pointer;
  padding: 0;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.25);
  transition: right 320ms cubic-bezier(0.32, 0.72, 0, 1), color 150ms;
}
.main.rail-open .rail-tab { right: 36px; }
.rail-tab:hover { color: var(--text); }
@media (max-width: 640px) {
  .tools-tab { left: 36px; }
  .main:not(.tools-open) .tools-tab { left: 0; }
  .main.tools-open .chart-pane { margin-left: 36px; }



  /* Collapse columns: the watchlist/chat/news rail slides away to the
     right — chart gets the full width. (The drawing toolbar collapses on
     every screen size via the rules above.) */
  .right-rail {
    transition: width 320ms cubic-bezier(0.32, 0.72, 0, 1), min-width 320ms cubic-bezier(0.32, 0.72, 0, 1);
    overflow: hidden;
  }
  .main:not(.rail-open) .right-rail {
    width: 0;
    min-width: 0;
    border-left-color: transparent;
  }
}
/* ── Fullscreen chart mode ─────────────────────────────────────────────── */
.fs-exit {
  position: fixed;
  top: 10px;
  right: 10px;
  z-index: 340;
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-panel-solid);
  color: var(--text-muted);
  cursor: pointer;
  padding: 0;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.3);
  transition: color 150ms, border-color 150ms;
}
.fs-exit:hover {
  color: var(--text);
  border-color: var(--border-strong);
}
/* One-time hint toast, top middle of the chart */
.fs-hint {
  position: fixed;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 350;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 8px 16px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-panel-solid);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
  text-align: center;
  pointer-events: none;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}
.fs-hint-enter-active,
.fs-hint-leave-active {
  transition: opacity 250ms, transform 250ms;
}
.fs-hint-enter-from,
.fs-hint-leave-to {
  opacity: 0;
  transform: translateX(-50%) translateY(-8px);
}
/* Screen-reader-only: present for landmarks/SEO, invisible on screen */
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
nav.right-rail {
  padding: 0;
  margin: 0;
}
.app {
  display: flex;
  flex-direction: column;
  height: 100vh;
  /* mobile browsers: 100vh includes the URL-bar area — dvh tracks the
     real viewport so the bottom axis isn't hidden behind browser chrome */
  height: 100dvh;
  background: var(--bg-app);
  transition: background 600ms cubic-bezier(0.4, 0, 0.2, 1);
}
.main {
  flex: 1;
  display: flex;
  min-height: 0;
  overflow: hidden;
  /* anchor for the watchlist overlay on mobile/tablet */
  position: relative;
}
.right-rail {
  width: 36px;
  min-width: 36px;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  flex-shrink: 0;
}
.rail-half {
  height: 36px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-watchlist);
  backdrop-filter: blur(20px) saturate(1.3);
  -webkit-backdrop-filter: blur(20px) saturate(1.3);
  border: none;
  border-left: 1px solid var(--border);
  outline: none;
  color: var(--text-muted);
  cursor: pointer;
  transition: background 200ms, color 200ms;
  flex-shrink: 0;
}
.alarm-badge {
  /* News countdown pill (like the chat unread badge): shows m:ss when a
     High-impact release is < 15 min away. Visible on the rail regardless
     of which panel is open. */
  position: absolute;
  top: -5px;
  left: 50%;
  transform: translateX(-50%);
  min-width: 24px;
  padding: 1px 4px;
  border-radius: 99px;
  background: #ef4444;
  color: #fff;
  font-size: 9px;
  font-weight: 900;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
  z-index: 5;
  animation: alarmPulse 1s ease-in-out infinite;
}
.alarm-badge.med {
  /* Medium-impact countdown: same pill, orange like the MED row badge. */
  background: linear-gradient(135deg, #fb923c, #f97316);
}
@keyframes alarmPulse {
  50% {
    transform: translateX(-50%) scale(1.15);
  }
}
.rail-half.news.alarm {
  color: var(--offline);
}
.rail-half.news.medalarm {
  color: #fb923c;
}
.unread-badge {
  position: absolute;
  top: 4px;
  right: 3px;
  min-width: 15px;
  height: 15px;
  padding: 0 3px;
  display: grid;
  place-items: center;
  border-radius: 99px;
  background: #ef4444;
  color: #fff;
  font-size: 9px;
  font-weight: 900;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
}
.rail-half {
  position: relative;
}
.rail-half:first-child {
  border-bottom: 1px solid var(--border);
}
.rail-half:hover {
  color: var(--text);
}
.rail-half.active {
  color: var(--accent);
}
.rail-lines {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.rail-lines span {
  display: block;
  width: 16px;
  height: 2px;
  background: var(--text-muted);
  border-radius: 2px;
  transition: all 200ms;
}
.rail-half.active .rail-lines span {
  background: var(--accent);
}
.rail-half:hover .rail-lines span {
  background: var(--text);
}
.rail-half.active:hover .rail-lines span {
  background: var(--accent-hover);
}

/* ── Server-down popup (Telegram push) ───────────────────────────────── */
.server-down-pop {
  position: fixed;
  inset: 0;
  margin: auto;
  width: min(400px, calc(100vw - 32px));
  height: fit-content;
  z-index: 900;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 26px 22px 20px;
  border-radius: 16px;
  border: 1px solid var(--border);
  background: var(--panel-bg, #14162b);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
  text-align: center;
}
.server-down-pop img {
  border-radius: 12px;
}
.server-down-pop h2 {
  font-size: 17px;
  font-weight: 800;
  color: var(--text);
  margin: 2px 0 0;
}
.sdp-fa {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-muted);
}
.sdp-text {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-muted);
}
.sdp-text b {
  color: var(--accent);
}
.sdp-tg {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  padding: 10px 18px;
  border-radius: 10px;
  background: #29a9eb;
  color: #fff;
  font-size: 13.5px;
  font-weight: 700;
  text-decoration: none;
  transition: filter 120ms, transform 120ms;
}
.sdp-tg:hover {
  filter: brightness(1.12);
  transform: translateY(-1px);
}
.sdp-continue {
  margin-top: 2px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 11.5px;
  cursor: pointer;
  text-decoration: underline;
}
.sdp-close {
  position: absolute;
  top: 10px;
  right: 12px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 15px;
  cursor: pointer;
  padding: 4px;
}
.sdp-close:hover {
  color: var(--text);
}
</style>
