/**
 * Cloudflare Worker entrypoint – kétlépcsős online elállási funkció Shopify webáruházakhoz
 * (45/2014. (II. 26.) Korm. rendelet 22. § (1a)–(1c); (EU) 2023/2673 → 2011/83/EU 11a. cikk).
 * https://github.com/lugosidomotor/online-elallas-shopify
 *
 * Only the default export is allowed here: workerd treats every named export of the main module as an entrypoint.
 */

import { handleFetch, handleScheduled } from "./core.js";

export default {
  fetch: handleFetch,
  scheduled: handleScheduled,
};
