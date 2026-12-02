import fetchRetry from "fetch-retry";
import fetchWithTimeout from "./fetchWithTimeout";

export const qfetch = fetchRetry(fetchWithTimeout, {
    retries: 2,
    retryDelay: 500,
});
