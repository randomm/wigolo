# ADR-0005: Kagi as a paid last step after the free engines

- Status: Accepted
- Date: 2027-01-02
- Supersedes: the part of ADR-0001 that puts Kagi in the `general` and `news` pools
- Keeps: ADR-0003 (results are transient, `/extract` is never called, spending is limited before the request)

## Context

A paid engine in the normal pool is asked on every search. That is how the earlier paid engine used up its balance. The free engines answer most searches well. What is missing is an answer when they are blocked or return pages that do not match.

## Decision

Kagi is not in any pool. The `hybrid` search provider asks it last, when a key is set and what the free engines and the sidecar returned is missing or weak:

- no results;
- results only from engines that cover part of the web, when the caller did not ask for those;
- a domain filter with fewer than two results;
- a fallback signal fired, and fewer than three results (or fewer than the caller asked for) match the words of the query.

It is not asked for a cache-only search, an image search, or when the caller named engines and `kagi` is not one of them. A caller who names `kagi` always gets it, inside the spending limits; the free engines run first then too.

Free results that match the query keep their place beside Kagi's. The ones that do not match go last.

One search call sends at most one request to Kagi, whatever number of query variants it has.

### Spending

- `WIGOLO_KAGI_DAILY_BUDGET_USD` (default 2) and `WIGOLO_KAGI_MONTHLY_BUDGET_USD` (default 10), in UTC days and months. 0 turns Kagi off.
- A request costs 0.012 USD. The cost is reserved in SQLite in one transaction before the request is sent, so parallel searches and restarts cannot pass the limit. If the reservation cannot be written, no request is sent.
- A request Kagi refused (400, 401, 403, 429) gives its reservation back. A timeout, a network error or a 5xx does not, because Kagi may have billed it.
- Requests are never retried.

### Failures

A 401 or 403 rests Kagi for 15 minutes, a 429 for its `Retry-After` or 5 minutes, and three other failures in a row for 5 minutes. A failed or refused request never makes a search worse: the free result is returned, with an entry in `engine_warnings`.

### Storage

Kagi results are kept in memory for at most 60 seconds, so that a repeated search is not paid for twice. They are never written to the search cache. Pages that wigolo then reads itself are its own fetches and are cached as usual.

## Consequences

- Without a key nothing changes.
- A weak search takes longer: Kagi is asked after the sidecar, not beside it.
- `core` and `searxng` search modes do not use Kagi. Neither does `research`, which asks the engines directly.
