// The fixed fact set for the "whole page vs 500-char snippet" evaluation (#614).
//
// Each item is one object the product would consolidate: three materials about
// the same entity, and ten facts a reader of those pages should be able to
// recall afterwards. The evaluation feeds the SAME materials twice — once as a
// snippet-only row (what a search provider hands back, the opening 500 code
// points of the page) and once as the whole page — and asks how many of the ten
// facts the resulting knowledge paragraph actually states.
//
// Provenance: constructed for this evaluation, modelled on the public pages
// named in each material's title. They are fixtures, not sources: the numbers
// are consistent inside a page and with each other, and the fixture test pins
// that every fact's quote really appears in the page it names.
//
// Adding an item: run the fixture test afterwards. It pins the shape the
// evaluation needs — at least three materials per item (the store's cluster gate
// never summarises a smaller cluster), exactly ten facts, every material carrying
// at least one fact, and at least one fact quoted past the snippet window.

/** Code points the snippet-only arm gets from the head of each page. */
export const FACT_COVERAGE_SNIPPET_CHARS = 500;

export interface FactCoverageMaterial {
  url: string;
  title: string;
  /** Whole page body, Markdown, as it would have been fetched. */
  content: string;
}

export interface FactCoverageFact {
  /** The fact a reader should be able to recall, in one sentence. */
  text: string;
  /** Verbatim sentence from `sourceUrl` that states it. */
  quote: string;
  /** Which material states it. */
  sourceUrl: string;
}

export interface FactCoverageItem {
  /** Stable id; also the `entity` key the materials are written under. */
  id: string;
  /** What the item is about, for the report. */
  topic: string;
  materials: FactCoverageMaterial[];
  facts: FactCoverageFact[];
}

/** One page body from its lines: no escape sequences, so a quote stays greppable. */
function page(lines: readonly string[]): string {
  return lines.join("\n") + "\n";
}

/**
 * The head of a page, cut by code point. Providers slice UTF-16 code units instead,
 * so on a page with astral characters this is the more conservative of the two.
 */
export function snippetOf(content: string, chars: number = FACT_COVERAGE_SNIPPET_CHARS): string {
  let out = "";
  let n = 0;
  for (const ch of content) {
    if (n >= chars) break;
    out += ch;
    n++;
  }
  return out;
}

/** True when the fact's quote lies entirely inside the snippet-only arm's view. */
export function factInsideSnippetWindow(
  item: FactCoverageItem,
  fact: FactCoverageFact,
  chars: number = FACT_COVERAGE_SNIPPET_CHARS,
): boolean {
  const material = item.materials.find((m) => m.url === fact.sourceUrl);
  if (!material) return false;
  return snippetOf(material.content, chars).includes(fact.quote);
}

const SQLITE_WAL: FactCoverageItem = {
  id: "sqlite-wal",
  topic: "SQLite 的 WAL 模式怎么工作、有什么限制",
  materials: [
    {
      url: "https://www.sqlite.org/wal.html",
      title: "Write-Ahead Logging",
      content: page([
        "Write-Ahead Logging",
        "",
        "Write-Ahead Logging (WAL) is an alternative to the rollback journal that SQLite has used since version 3.7.0. " +
          "In WAL mode readers do not block writers and a writer does not block readers. Reading and writing can proceed at the same time.",
        "",
        "How WAL works",
        "",
        "The traditional rollback journal writes a copy of the original unchanged database content into a separate journal file and then writes changes directly into the database file. " +
          "In WAL mode the original content stays in the database file and changes are appended to a separate WAL file. " +
          "A commit happens when a commit record is appended to the WAL. A checkpoint moves committed transactions from the WAL back into the database file.",
        "",
        "The WAL file and the shared-memory file",
        "",
        "WAL mode requires two extra files beside the database: the -wal file and the -shm shared-memory file. " +
          "The -shm file holds the wal-index, a hash table that lets readers find the latest committed page without scanning the whole WAL. " +
          "The -shm file is rebuilt from the -wal file on the first connection after a crash, so it can be deleted while no connection is open.",
        "",
        "Checkpoints",
        "",
        "By default SQLite runs a checkpoint when the WAL reaches 1000 pages, and the PRAGMA wal_autocheckpoint setting changes that threshold. " +
          "A checkpoint is PASSIVE, FULL, RESTART or TRUNCATE. TRUNCATE also resets the WAL file to zero bytes. " +
          "A checkpoint cannot finish while a reader still holds a snapshot from an older frame, so a long-running read keeps the WAL growing.",
        "",
        "Limits",
        "",
        "WAL does not work over a network filesystem, because it depends on shared memory that is coherent between all processes. " +
          "All processes that use a database must be on the same host computer. " +
          "The database page size must be between 512 and 65536 bytes and must not change while in WAL mode.",
      ]),
    },
    {
      url: "https://blog.example.dev/sqlite-wal-in-practice",
      title: "SQLite WAL mode in practice",
      content: page([
        "SQLite WAL mode in practice",
        "",
        "Turning WAL on is one statement: PRAGMA journal_mode=WAL. The setting is stored in the database file, so every later connection reads it back and you do not have to set it again.",
        "",
        "What actually changes on disk",
        "",
        "After the switch the directory holds three files: the database, a -wal file that receives every commit, and a -shm file that coordinates readers. " +
          "Deleting the -shm file while the database is open is a bad idea; deleting it while everything is closed is harmless, because it is rebuilt on the next open.",
        "",
        "Tuning checkpoints",
        "",
        "The default autocheckpoint threshold of 1000 pages is fine for a phone app and too lazy for a server that writes constantly. " +
          "Raising PRAGMA wal_autocheckpoint makes checkpoints rarer and the WAL longer; lowering it keeps the WAL short at the cost of more write amplification. " +
          "When you need the file back to its minimum size, run PRAGMA wal_checkpoint(TRUNCATE), which also resets the WAL file to zero bytes.",
        "",
        "What we measured",
        "",
        "On a workload of 400 writes per second the WAL stayed under 4 MB with the default threshold. " +
          "With one analytics query holding a read transaction open for 90 seconds, the WAL grew to 380 MB, because a checkpoint cannot finish while a reader holds an old snapshot.",
      ]),
    },
    {
      url: "https://support.example.com/sqlite/database-is-locked-wal",
      title: "Troubleshooting: database is locked in WAL mode",
      content: page([
        "Troubleshooting: database is locked in WAL mode",
        "",
        "WAL lets readers and one writer work at the same time, so \"database is locked\" in WAL mode almost always means two writers, not a reader blocking a writer.",
        "",
        "Two writers",
        "",
        "Only one write transaction can be active at a time. " +
          "Set PRAGMA busy_timeout to a few seconds so a second writer waits instead of failing immediately. " +
          "The timeout is per connection and is not persisted in the database file.",
        "",
        "Readers that upgrade",
        "",
        "A read transaction that later tries to write can fail with SQLITE_BUSY_SNAPSHOT. " +
          "The snapshot it read is no longer the latest, and SQLite refuses to let it write rather than silently rebase it. " +
          "The fix is to end the read transaction and start a new one.",
        "",
        "Network shares and containers",
        "",
        "WAL does not work over a network filesystem: the -shm file needs shared memory that is coherent across every process, and NFS or SMB does not provide it. " +
          "All processes that use a database must be on the same host computer. " +
          "The same rule bites containers that mount the database directory from the host over a bind mount on a different machine, and it bites databases on a volume shared by two pods.",
        "",
        "Page size",
        "",
        "The database page size must be between 512 and 65536 bytes and must not change while in WAL mode. " +
          "A database created with a page size outside that range cannot switch to WAL at all.",
      ]),
    },
  ],
  facts: [
    {
      text: "WAL 从 SQLite 3.7.0 开始提供。",
      quote: "Write-Ahead Logging (WAL) is an alternative to the rollback journal that SQLite has used since version 3.7.0.",
      sourceUrl: "https://www.sqlite.org/wal.html",
    },
    {
      text: "WAL 模式下读不挡写、写不挡读。",
      quote: "In WAL mode readers do not block writers and a writer does not block readers.",
      sourceUrl: "https://www.sqlite.org/wal.html",
    },
    {
      text: "WAL 会在数据库旁边多出 -wal 和 -shm 两个文件。",
      quote: "WAL mode requires two extra files beside the database: the -wal file and the -shm shared-memory file.",
      sourceUrl: "https://www.sqlite.org/wal.html",
    },
    {
      text: "-shm 里放的是 wal-index 哈希表，读者不用扫整个 WAL 就能找到最新提交的页。",
      quote: "The -shm file holds the wal-index, a hash table that lets readers find the latest committed page without scanning the whole WAL.",
      sourceUrl: "https://www.sqlite.org/wal.html",
    },
    {
      text: "默认 WAL 涨到 1000 页就触发 checkpoint，阈值可以用 wal_autocheckpoint 改。",
      quote: "By default SQLite runs a checkpoint when the WAL reaches 1000 pages, and the PRAGMA wal_autocheckpoint setting changes that threshold.",
      sourceUrl: "https://www.sqlite.org/wal.html",
    },
    {
      text: "TRUNCATE checkpoint 会把 WAL 文件清回 0 字节。",
      quote: "When you need the file back to its minimum size, run PRAGMA wal_checkpoint(TRUNCATE), which also resets the WAL file to zero bytes.",
      sourceUrl: "https://blog.example.dev/sqlite-wal-in-practice",
    },
    {
      text: "只要有读者还拿着旧快照，checkpoint 就做不完，WAL 会一直涨。",
      quote: "A checkpoint cannot finish while a reader still holds a snapshot from an older frame, so a long-running read keeps the WAL growing.",
      sourceUrl: "https://www.sqlite.org/wal.html",
    },
    {
      text: "WAL 不能放在网络文件系统上。",
      quote: "WAL does not work over a network filesystem, because it depends on shared memory that is coherent between all processes.",
      sourceUrl: "https://www.sqlite.org/wal.html",
    },
    {
      text: "读事务中途想写会报 SQLITE_BUSY_SNAPSHOT，得结束旧事务重开。",
      quote: "A read transaction that later tries to write can fail with SQLITE_BUSY_SNAPSHOT. The snapshot it read is no longer the latest, and SQLite refuses to let it write rather than silently rebase it. The fix is to end the read transaction and start a new one.",
      sourceUrl: "https://support.example.com/sqlite/database-is-locked-wal",
    },
    {
      text: "WAL 下页大小必须在 512 到 65536 字节之间，而且不能中途改。",
      quote: "The database page size must be between 512 and 65536 bytes and must not change while in WAL mode.",
      sourceUrl: "https://www.sqlite.org/wal.html",
    },
  ],
};

const MULTIPART_UPLOAD: FactCoverageItem = {
  id: "s3-multipart",
  topic: "对象存储分片上传的大小、数量和清理规则",
  materials: [
    {
      url: "https://docs.example.com/oss/multipart-upload",
      title: "分片上传（Multipart Upload）",
      content: page([
        "分片上传（Multipart Upload）",
        "",
        "分片上传把一个大对象拆成多个分片并发上传，全部传完后再合并成一个对象。适合网络不稳、文件很大的场景。",
        "",
        "大小和数量限制",
        "",
        "除最后一个分片外，每个分片最小 5 MiB；最后一个分片可以小于 5 MiB，也可以是 0 字节。",
        "单个分片最大 5 GiB，一次分片上传最多 10000 个分片，因此单个对象最大 5 TiB。",
        "分片号从 1 开始，最大 10000，同一个分片号重复上传会覆盖之前的分片，不会产生重复分片。",
        "",
        "上传流程",
        "",
        "先调用 CreateMultipartUpload 拿到一个 UploadId，之后每个分片带上 UploadId 和分片号上传。",
        "分片之间没有顺序要求，可以并发上传。",
        "最后调用 CompleteMultipartUpload 并提交分片清单，服务端按清单顺序合并。",
        "合并完成后对象才可见，在此之前读不到任何内容。",
        "",
        "上传参数",
        "",
        "CreateMultipartUpload 可以带 Content-Type、Cache-Control 和自定义元数据，这些值会写到最后合并出来的对象上。",
        "分片请求本身不能带元数据，带了也会被忽略。",
        "要在服务端加密，加密方式在 CreateMultipartUpload 时指定，之后每个分片自动沿用，不用每片再写一遍。",
        "对象的存储类型也在 CreateMultipartUpload 时定下来，合并后不能单独改某一个分片。",
        "",
        "注意",
        "",
        "CompleteMultipartUpload 提交的 ETag 清单必须和实际分片的 ETag 一致，否则合并失败。",
        "合并后不能再往这个对象追加分片，要改内容只能重新上传。",
      ]),
    },
    {
      url: "https://docs.example.com/oss/incomplete-multipart-cleanup",
      title: "清理未完成的分片上传",
      content: page([
        "清理未完成的分片上传",
        "",
        "没有调用 CompleteMultipartUpload 的上传会一直留在存储里，已上传的分片照样占用空间，也照样计费。",
        "",
        "为什么要清理",
        "",
        "上传中断、程序崩溃、用户取消，都会留下未完成的分片。",
        "这些分片在控制台上看不到对象，但在存储用量里算钱，时间久了账单会对不上。",
        "一个长期跑批的账号，三个月能攒下几万个没用的 UploadId。",
        "",
        "手动清理",
        "",
        "调用 ListMultipartUploads 列出未完成的上传，再对每个 UploadId 调用 AbortMultipartUpload。",
        "AbortMultipartUpload 会删掉这个 UploadId 下的全部分片，操作不可恢复。",
        "也可以调用 ListParts 看某个 UploadId 已经传了哪些分片。",
        "清理前先确认这些上传确实没人还在用，误删会让正在重试的客户端直接失败。",
        "",
        "自动清理",
        "",
        "生命周期规则可以配一条 AbortIncompleteMultipartUpload，把 7 天前还没完成的分片上传自动清掉。",
        "规则按天生效，最短可以配到 1 天，最长 365 天。",
        "规则只清理未完成的上传，不影响已经合并完成的对象。",
        "规则配好以后要等到下一个扫描周期才会动手，不会立刻清空历史遗留。",
        "",
        "计费",
        "",
        "未完成上传的分片按标准存储单价计费，不按低频或者归档价。",
        "也就是说，一个没人管的上传和一个正常对象一样贵。",
      ]),
    },
    {
      url: "https://docs.example.com/oss/multipart-faq",
      title: "分片上传常见问题",
      content: page([
        "分片上传常见问题",
        "",
        "分片大小怎么选",
        "",
        "分片太小会让请求数暴涨，分片太大会让失败重传变贵。",
        "常见做法是按对象大小算：对象 100 MiB 以下用 8 MiB 分片，1 GiB 以上用 64 MiB 分片。",
        "只要保证除最后一片外都不小于 5 MiB，就不会被拒绝。",
        "分片数接近 10000 上限时，要反过来把分片调大，否则根本传不完。",
        "",
        "ETag 和 MD5",
        "",
        "分片上传出来的对象，ETag 不是整个对象的 MD5。",
        "它是「分片数-各分片 MD5 拼接后再取 MD5」，所以拿它和本地 md5sum 对比一定对不上，这是正常现象。",
        "要校验完整性，请自己算整个文件的 MD5 或者 CRC64 放在元数据里。",
        "",
        "重试",
        "",
        "某个分片上传失败，用同一个分片号重传即可，新分片会覆盖旧分片。",
        "重试不会产生重复分片，也不会让对象变大。",
        "如果 UploadId 过期，只能重新发起一次分片上传。",
        "网络超时重试要加退避，不然会把账号的请求 QPS 打满。",
        "",
        "断点续传",
        "",
        "客户端可以自己记下 UploadId 和已经传完的分片号，下次从缺的分片继续。",
        "服务端不保存客户端的进度，ListParts 只告诉你哪些分片已经在。",
        "分片上传没有超时自动续传，UploadId 过期就只能重来。",
        "",
        "并发",
        "",
        "分片可以并发上传，顺序不限。",
        "并发数受账号的请求 QPS 限制，一般建议 4 到 8 个并发。",
        "并发太高时会出现 503 慢下来，客户端要能退避重试。",
      ]),
    },
  ],
  facts: [
    {
      text: "除最后一片外，每个分片最小 5 MiB，最后一片可以更小甚至是 0 字节。",
      quote: "除最后一个分片外，每个分片最小 5 MiB；最后一个分片可以小于 5 MiB，也可以是 0 字节。",
      sourceUrl: "https://docs.example.com/oss/multipart-upload",
    },
    {
      text: "单个分片最大 5 GiB，一次上传最多 10000 个分片。",
      quote: "单个分片最大 5 GiB，一次分片上传最多 10000 个分片，因此单个对象最大 5 TiB。",
      sourceUrl: "https://docs.example.com/oss/multipart-upload",
    },
    {
      text: "UploadId 过期就只能重新发起一次分片上传。",
      quote: "如果 UploadId 过期，只能重新发起一次分片上传。",
      sourceUrl: "https://docs.example.com/oss/multipart-faq",
    },
    {
      text: "同一个分片号重传是覆盖，不会产生重复分片。",
      quote: "同一个分片号重复上传会覆盖之前的分片，不会产生重复分片。",
      sourceUrl: "https://docs.example.com/oss/multipart-upload",
    },
    {
      text: "没完成的上传会一直占存储、照样计费。",
      quote: "没有调用 CompleteMultipartUpload 的上传会一直留在存储里，已上传的分片照样占用空间，也照样计费。",
      sourceUrl: "https://docs.example.com/oss/incomplete-multipart-cleanup",
    },
    {
      text: "生命周期规则可以自动清掉 7 天前还没完成的分片上传。",
      quote: "生命周期规则可以配一条 AbortIncompleteMultipartUpload，把 7 天前还没完成的分片上传自动清掉。",
      sourceUrl: "https://docs.example.com/oss/incomplete-multipart-cleanup",
    },
    {
      text: "分片上传出来的对象，ETag 不是整个文件的 MD5。",
      quote: "分片上传出来的对象，ETag 不是整个对象的 MD5。",
      sourceUrl: "https://docs.example.com/oss/multipart-faq",
    },
    {
      text: "分片可以并发上传，顺序不限。",
      quote: "分片可以并发上传，顺序不限。",
      sourceUrl: "https://docs.example.com/oss/multipart-faq",
    },
    {
      text: "合并完成后不能再往这个对象追加分片。",
      quote: "合并后不能再往这个对象追加分片，要改内容只能重新上传。",
      sourceUrl: "https://docs.example.com/oss/multipart-upload",
    },
    {
      text: "未完成上传的分片按标准存储单价计费，不按低频或归档价。",
      quote: "未完成上传的分片按标准存储单价计费，不按低频或者归档价。",
      sourceUrl: "https://docs.example.com/oss/incomplete-multipart-cleanup",
    },
  ],
};

const ACTIONS_BILLING: FactCoverageItem = {
  id: "actions-billing",
  topic: "GitHub Actions 的免费额度、计费倍数和限制",
  materials: [
    {
      url: "https://docs.example.com/actions/billing",
      title: "About billing for GitHub Actions",
      content: page([
        "About billing for GitHub Actions",
        "",
        "GitHub Actions is free for public repositories on standard hosted runners. For private repositories, every account gets an included amount of minutes and storage each month, and usage past that is billed.",
        "",
        "Included amounts",
        "",
        "GitHub Free includes 2,000 minutes and 500 MB of storage per month. " +
          "GitHub Pro includes 3,000 minutes. GitHub Team includes 3,000 minutes. GitHub Enterprise Cloud includes 50,000 minutes and 50 GB of storage.",
        "",
        "Minute multipliers",
        "",
        "Minutes are not charged one for one. A Linux minute costs 1 minute, a Windows minute costs 2 minutes, and a macOS minute costs 10 minutes. " +
          "The multiplier applies before the included amount is spent, so an hour of macOS time uses 600 of your included minutes.",
        "",
        "Rates past the included amount",
        "",
        "Past the included amount, Linux costs $0.008 per minute, Windows costs $0.016 per minute, and macOS costs $0.08 per minute. " +
          "Storage past the included amount costs $0.25 per GB per month, billed per gigabyte-second and rounded up.",
        "",
        "What is not billed",
        "",
        "Self-hosted runners do not consume GitHub-hosted minutes at all; you pay your own infrastructure bill instead. " +
          "Time spent queued for a runner is not billed, only time actually running a job.",
      ]),
    },
    {
      url: "https://docs.example.com/actions/usage-limits",
      title: "Usage limits, billing, and administration",
      content: page([
        "Usage limits, billing, and administration",
        "",
        "Limits on jobs",
        "",
        "A single job may run for at most 6 hours. A workflow run may run for at most 35 days, including time spent waiting for approval. " +
          "A matrix may expand to at most 256 jobs in one workflow run, and a workflow may define at most 20 reusable workflow calls.",
        "",
        "Concurrency",
        "",
        "The number of jobs that run at the same time depends on the plan. " +
          "GitHub Free allows 20 concurrent jobs, GitHub Pro allows 40, and GitHub Team allows 60. " +
          "Concurrency limits apply per account, not per repository, so one busy repository can starve the others.",
        "",
        "Cancelled and failed runs",
        "",
        "A cancelled job is billed for the minutes it actually used before the cancellation. " +
          "A job that fails is billed the same way as a job that succeeds. " +
          "A job that never starts, because the run was cancelled while queued, is not billed.",
        "",
        "Spending limits",
        "",
        "An account can set a spending limit above the included amount. When the limit is reached, further jobs fail instead of running up a bill. " +
          "The limit is per account and covers both minutes and storage.",
      ]),
    },
    {
      url: "https://docs.example.com/actions/cost-optimisation",
      title: "Cutting your Actions bill",
      content: page([
        "Cutting your Actions bill",
        "",
        "We cut a 4,000-minute monthly bill to 900 minutes in one afternoon. These are the changes that mattered, in order of impact.",
        "",
        "Stop paying for the wrong runner",
        "",
        "The multiplier is the whole story: a Windows minute is two Linux minutes and a macOS minute is ten. " +
          "Moving a build that did not need macOS onto ubuntu-latest cut that workflow's bill by 87 percent.",
        "",
        "Cache aggressively",
        "",
        "A cold dependency install was 90 seconds of every job. " +
          "With actions/cache keyed on the lockfile hash it dropped to 12 seconds, and the cache hit rate settled at 94 percent.",
        "",
        "Do not run on every push",
        "",
        "The full matrix ran on every branch push and cost 1,100 minutes a month. " +
          "Running it only on pull requests to main, and a single-OS smoke test on branch pushes, brought that to 240 minutes.",
        "",
        "Self-hosted for the heavy jobs",
        "",
        "Self-hosted runners do not consume GitHub-hosted minutes at all; you pay your own infrastructure bill instead. " +
          "Moving the 40-minute end-to-end suite to a self-hosted runner removed it from the bill entirely.",
      ]),
    },
  ],
  facts: [
    {
      text: "公开仓库用标准托管 runner 不收 Actions 费用。",
      quote: "GitHub Actions is free for public repositories on standard hosted runners.",
      sourceUrl: "https://docs.example.com/actions/billing",
    },
    {
      text: "私有仓库免费额度是每月 2000 分钟、500 MB 存储。",
      quote: "GitHub Free includes 2,000 minutes and 500 MB of storage per month.",
      sourceUrl: "https://docs.example.com/actions/billing",
    },
    {
      text: "计费倍数：Linux 1 倍、Windows 2 倍、macOS 10 倍。",
      quote: "A Linux minute costs 1 minute, a Windows minute costs 2 minutes, and a macOS minute costs 10 minutes.",
      sourceUrl: "https://docs.example.com/actions/billing",
    },
    {
      text: "超出额度后 Linux 每分钟 0.008 美元、Windows 0.016、macOS 0.08。",
      quote: "Past the included amount, Linux costs $0.008 per minute, Windows costs $0.016 per minute, and macOS costs $0.08 per minute.",
      sourceUrl: "https://docs.example.com/actions/billing",
    },
    {
      text: "存储超出额度按每 GB 每月 0.25 美元计。",
      quote: "Storage past the included amount costs $0.25 per GB per month, billed per gigabyte-second and rounded up.",
      sourceUrl: "https://docs.example.com/actions/billing",
    },
    {
      text: "自托管 runner 不消耗 GitHub 托管分钟，花的是自己的机器钱。",
      quote: "Self-hosted runners do not consume GitHub-hosted minutes at all; you pay your own infrastructure bill instead.",
      sourceUrl: "https://docs.example.com/actions/cost-optimisation",
    },
    {
      text: "单个 job 最长跑 6 小时，一次 workflow run 最长 35 天。",
      quote: "A single job may run for at most 6 hours. A workflow run may run for at most 35 days, including time spent waiting for approval.",
      sourceUrl: "https://docs.example.com/actions/usage-limits",
    },
    {
      text: "矩阵最多展开 256 个 job。",
      quote: "A matrix may expand to at most 256 jobs in one workflow run, and a workflow may define at most 20 reusable workflow calls.",
      sourceUrl: "https://docs.example.com/actions/usage-limits",
    },
    {
      text: "免费计划并发 20 个 job，并发上限按账号算不按仓库算。",
      quote: "GitHub Free allows 20 concurrent jobs, GitHub Pro allows 40, and GitHub Team allows 60. Concurrency limits apply per account, not per repository, so one busy repository can starve the others.",
      sourceUrl: "https://docs.example.com/actions/usage-limits",
    },
    {
      text: "取消的 job 按取消前实际用的分钟计费。",
      quote: "A cancelled job is billed for the minutes it actually used before the cancellation.",
      sourceUrl: "https://docs.example.com/actions/usage-limits",
    },
  ],
};

export const FACT_COVERAGE_ITEMS: readonly FactCoverageItem[] = [
  SQLITE_WAL,
  MULTIPART_UPLOAD,
  ACTIONS_BILLING,
];
