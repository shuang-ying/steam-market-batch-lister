import { BatchDelistUI } from './delist-ui';
import { getActiveAppIdFromPage, resolveSteamPageContext } from './inventory';
import { BatchListerUI } from './ui';

const INVENTORY_URL_PATTERN =
  /^https?:\/\/steamcommunity\.com\/(?:my|id\/[^/]+|profiles\/\d+)\/inventory(?:\/.*)?(?:[?#].*)?$/i;

const MARKET_HOME_URL_PATTERN =
  /^https?:\/\/steamcommunity\.com\/market(?:\/(?:home|activelistings|mylistings|buyorders|history))?\/?(?:[?#].*)?$/i;

function isInventoryPage(): boolean {
  return INVENTORY_URL_PATTERN.test(window.location.href);
}

function isMarketHomePage(): boolean {
  return MARKET_HOME_URL_PATTERN.test(window.location.href);
}

function waitForDomReady(): Promise<void> {
  if (document.readyState === 'interactive' || document.readyState === 'complete') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    document.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
  });
}

async function waitForSteamInventoryReady(timeoutMs = 15000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (
      document.body &&
      (getActiveAppIdFromPage() > 0 ||
        document.getElementById('inventories') ||
        document.querySelector('.filter_ctn'))
    ) {
      return true;
    }
    await new Promise((r) => window.setTimeout(r, 200));
  }
  return Boolean(document.body);
}

async function waitForSteamMarketReady(timeoutMs = 12000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (
      document.body &&
      (document.getElementById('myListings') ||
        document.getElementById('tabContentsMyListings') ||
        document.querySelector('.market_tab_well_tabs') ||
        document.querySelector('[id^="mylisting_"]') ||
        document.querySelector('a[href*="/market/activelistings"]') ||
        window.location.pathname.toLowerCase().includes('/market/activelistings'))
    ) {
      return true;
    }
    await new Promise((r) => window.setTimeout(r, 200));
  }
  return Boolean(document.body);
}

let mountedLister: BatchListerUI | null = null;
let mountedDelister: BatchDelistUI | null = null;
let routeWatcherAttached = false;

async function tryMountForCurrentRoute(): Promise<void> {
  try {
    if (isInventoryPage()) {
      await waitForDomReady();
      await waitForSteamInventoryReady();

      const ctx = resolveSteamPageContext(true);
      if (ctx.viewingOwnProfile === false) {
        return;
      }

      if (!mountedLister) {
        mountedLister = new BatchListerUI();
      }
      await mountedLister.mount();
      return;
    }

    if (isMarketHomePage()) {
      await waitForDomReady();
      await waitForSteamMarketReady();

      if (!mountedDelister) {
        mountedDelister = new BatchDelistUI();
      }
      await mountedDelister.mount();
    }
  } catch (err) {
    console.error('[SMBL] mount failed:', err);
  }
}

export default async function main(): Promise<void> {
  await tryMountForCurrentRoute();

  // Also watch SPA navigations on steamcommunity.com so navigating from profile/market -> inventory mounts automatically
  if (!routeWatcherAttached && /^https?:\/\/steamcommunity\.com\//i.test(window.location.href)) {
    routeWatcherAttached = true;
    let lastHref = window.location.href;
    const onRouteChange = () => {
      if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        void tryMountForCurrentRoute();
      }
    };
    window.addEventListener('popstate', onRouteChange);
    const nav = (window as unknown as { navigation?: EventTarget }).navigation;
    nav?.addEventListener?.('currententrychange', onRouteChange);
  }
}
