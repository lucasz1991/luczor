const WEB_READS = new Set(['web_search', 'web_read'])

/**
 * Public page reads load one address in the internal browser and close it again. They need the same
 * approval and mode as browser_open, but leave no state whose outcome could stay unconfirmed: a
 * failed read may simply be repeated.
 */
export const isWebRead = (name: string): boolean => WEB_READS.has(name)
