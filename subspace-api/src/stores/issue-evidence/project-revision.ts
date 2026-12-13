import { sql, type SQL } from "drizzle-orm";

const base = sql`1000000`;
const coefficientCount = 6;
const indices = Array.from({ length: coefficientCount }, (_, index) => index);

function digits(value: SQL, count: number) {
  return Array.from({ length: count }, (_, index) => {
    const place = sql.raw(String(10 ** (6 * index)));
    return sql`(cast(${value} as bigint) / ${place} % ${base})`;
  });
}

function coefficientSums(value: SQL, digitCount: number) {
  const rankDigits = digits(sql`rn`, 3);
  const valueDigits = digits(value, digitCount);
  return indices.flatMap((index) => {
    const products = rankDigits.flatMap((rank, offset) => {
      const digit = valueDigits[index - offset];
      return digit ? [sql`${rank} * ${digit}`] : [];
    });
    if (products.length === 0) return [sql`0`, sql`0`];
    const coefficient = sql.join(products, sql` + `);
    return [
      sql`cast(coalesce(sum((${coefficient}) / ${base}), 0) as bigint)`,
      sql`cast(coalesce(sum((${coefficient}) % ${base}), 0) as bigint)`,
    ];
  });
}

const numberSums = sql.join(coefficientSums(sql`number`, 4), sql`, `);
const timeSums = sql.join(coefficientSums(sql`time_residue`, 2), sql`, `);
const positions = sql.join(
  indices.map((index) => sql`(${sql.raw(String(index))})`),
  sql`, `,
);

/** Compute the count and exact weighted sums over ordered_issues as one decimal revision. */
export function projectEvidenceRevision(backend: "postgres" | "sqlite") {
  const array = backend === "postgres" ? sql`json_build_array` : sql`json_array`;
  // SQLite's database is < 2^48 bytes and each issue stores > 128 bytes in required UUIDs
  // alone. Thus N and rn are < 2^41. PostgreSQL's unique positive issue numbers are 32-bit.
  // Three base-B digits cover rn and four cover a positive 64-bit issue number. Each product
  // coefficient is < 3B². Summing its quotient and remainder separately keeps them below
  // 3BN and BN. Carrying these sums uses at most (4B + 5)N < 2^63 for B = 10^6.
  return sql`
    with recursive
    subtotals as (
      select count(*) as issue_count,
        ${array}(${numberSums}) as number_sums,
        ${array}(${timeSums}) as time_sums
      from ordered_issues
    ), positions(position) as (values ${positions}),
    coefficients as (
      select position,
        cast(number_sums ->> (2 * position) as bigint) as number_high,
        cast(number_sums ->> (2 * position + 1) as bigint) as number_low,
        cast(time_sums ->> (2 * position) as bigint) as time_high,
        cast(time_sums ->> (2 * position + 1) as bigint) as time_low
      from subtotals cross join positions
    ), packed(position, number_carry, time_carry, number_text, time_text) as (
      select 0, cast(0 as bigint), cast(0 as bigint), cast('' as text), cast('' as text)
      union all
      select p.position + 1,
        c.number_high + (c.number_low + p.number_carry) / ${base},
        c.time_high + (c.time_low + p.time_carry) / ${base},
        substr(cast(${base} + (c.number_low + p.number_carry) % ${base} as text), 2) || p.number_text,
        substr(cast(${base} + (c.time_low + p.time_carry) % ${base} as text), 2) || p.time_text
      from packed p join coefficients c on c.position = p.position
    )
    select cast(issue_count as text) || '.'
      || coalesce(nullif(ltrim(cast(number_carry as text) || number_text, '0'), ''), '0') || '.'
      || coalesce(nullif(ltrim(cast(time_carry as text) || time_text, '0'), ''), '0') as revision
    from packed cross join subtotals
    where position = ${coefficientCount}
  `;
}
