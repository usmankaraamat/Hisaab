/* Reading the transactions table forward from a cursor, one page at a time. */

export const PAGE = 500;

/** Page through everything after `cursor`. */
export async function pullPages(sb, { cursor, apply, advance }) {
  let pulled = 0;

  for (;;) {
    const { data, error } = await sb
      .from('transactions')
      .select('*')
      .gt('updated_at', cursor)
      .order('updated_at', { ascending: true })
      .limit(PAGE);
    if (error) throw error;
    if (!data?.length) break;

    await apply(data);
    pulled += data.length;

    const last = data[data.length - 1].updated_at;
    // One statement stamps every row it touches alike, so a full page can end
    // part-way through a group sharing `last`. The next page starts strictly
    // after it, so the rest of the group is read here or never.
    if (data.length === PAGE) {
      for (let from = 0; ; from += PAGE) {
        const { data: tied, error: tiedError } = await sb
          .from('transactions')
          .select('*')
          .eq('updated_at', last)
          .order('id', { ascending: true })
          .range(from, from + PAGE - 1);
        if (tiedError) throw tiedError;
        await apply(tied);
        if (tied.length < PAGE) break;
      }
    }
    cursor = last;
    await advance(cursor);

    if (data.length < PAGE) break;
  }

  return { pulled };
}
