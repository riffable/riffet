use std::time::Instant;

use riffet_prose::excerpt::excerpt_markdown;
use riffet_prose::highlight::highlight_doc;
use riffet_prose::ir::*;
use riffet_prose::math_layout::layout_math;
use riffet_prose::parser::parse_document;
use riffet_prose::stream::StreamDoc;
use riffet_prose::wire::encode_document;

fn percentile_us(samples: &mut [u128], p: f64) -> f64 {
    samples.sort_unstable();
    let idx = (((samples.len() - 1) as f64) * p).round() as usize;
    samples[idx.min(samples.len() - 1)] as f64
}

fn build_50kb_mixed_doc() -> String {
    let section = r#"## 模块性能与架构评审

**结论：**在 500,000 文件大仓上，吞吐从 ~1.18 GiB 降到 ~420 MiB，成本约 $5 到 $10。详见 `apps/server/src/workspace/index-engine.ts:142` 以及 https://example.com/docs/spec。行内公式 \(\alpha^2 + \beta^2 = \gamma^2\) 与键盘快捷键 <kbd>⌘K</kbd> 均支持。

> [!TIP]
> 增量解析仅重算脏尾块，历史定稿块零拷贝复用。

| 指标 | 旧引擎 | 新引擎 `riffet-prose` | 备注说明（含较长中文列宽阻尼测试） |
| --- | ---: | ---: | --- |
| 冷解析 50KB | 18.4 ms | < 2.0 ms | 四端共享同一份 Compact Binary Flat IR |
| 增量追尾 64B | 12.1 ms | < 0.3 ms | 通过全局符号表解耦避免引用定义触发整篇重算 |

```rust
#[derive(Debug, Clone)]
pub struct IndexSegment {
    pub files: usize,
    pub path: String,
}

pub fn build_segment(root: &str) -> Result<IndexSegment, std::io::Error> {
    let limit = MAX_SEGMENT_FILES;
    println!("root={root}\nlimit={limit}");
    Ok(IndexSegment { files: limit, path: root.to_string() })
}
```

```diff
--- a/src/router.ts
+++ b/src/router.ts
@@ -12,3 +12,3 @@
 export function route(path: string) {
-  return legacyDispatch(path, false);
+  return nativeDispatch(path, true);
 }
```

$$
\mathcal{L}(\theta) = -\frac{1}{N} \sum_{i=1}^{N} \log p_\theta(y_i \mid x_i) + \lambda \|\theta\|_2^2
$$

:::details[查看详细配置与指标]
```riffet:metrics
title: 核心预算
WASM Gzip | 227 KB | -68% | success
Cold Parse | < 2 ms | 10x | accent
```
:::

"#;
    let mut doc = String::with_capacity(56_000);
    let mut idx = 1;
    while doc.len() < 50_000 {
        doc.push_str(&format!("# Chapter {idx}\n\n"));
        doc.push_str(section);
        idx += 1;
    }
    doc
}

fn main() {
    println!("=== riffet-prose SOTA Benchmark & Pathological Stress Suite ===");
    println!("build_hash: {}", riffet_prose::BUILD_HASH);

    // 1. 50 KB mixed document cold parse + binary encode
    let doc50k = build_50kb_mixed_doc();
    let mut cold_us = Vec::with_capacity(60);
    let mut wire_bytes = 0usize;
    let mut block_count = 0usize;
    for _ in 0..60 {
        let t0 = Instant::now();
        let parsed = parse_document(&doc50k, DEFAULT_PARSE_FLAGS);
        let wire = encode_document(&parsed);
        cold_us.push(t0.elapsed().as_micros());
        wire_bytes = wire.len();
        block_count = parsed.blocks.len();
    }
    println!(
        "[1] 50KB Cold Parse+Encode ({} bytes -> {} blocks, {} wire bytes): P50={:.2}ms P95={:.2}ms P99={:.2}ms",
        doc50k.len(),
        block_count,
        wire_bytes,
        percentile_us(&mut cold_us, 0.50) / 1000.0,
        percentile_us(&mut cold_us, 0.95) / 1000.0,
        percentile_us(&mut cold_us, 0.99) / 1000.0,
    );

    // 2. Streaming O(tail) 64-byte incremental append on 50KB document
    let mut stream = StreamDoc::new(DEFAULT_PARSE_FLAGS);
    let mut growing = doc50k.clone();
    growing.push_str("\n\nFinal streaming paragraph: ");
    let _ = stream.update(&growing, true); // prime settled prefix
    let mut tail_parse_us = Vec::with_capacity(80);
    let mut tail_total_us = Vec::with_capacity(80);
    let mut last_settled = 0u32;
    let mut last_total = 0usize;
    for i in 0..80 {
        growing.push_str(&format!(
            "chunk_{i:02} **增量** token `src/app.ts:{i}` and \\(x_{i}\\) "
        ));
        let t0 = Instant::now();
        let d = stream.update(&growing, true);
        let t_parse = t0.elapsed().as_micros();
        let _wire = encode_document(&d);
        tail_parse_us.push(t_parse);
        tail_total_us.push(t0.elapsed().as_micros());
        last_settled = d.settled_prefix_blocks;
        last_total = d.blocks.len();
    }
    println!(
        "[2] 50KB Streaming 64B Tail Append (settled {}/{} blocks): parse P50={:.3}ms P99={:.3}ms | +full-wire P50={:.3}ms P99={:.3}ms",
        last_settled,
        last_total,
        percentile_us(&mut tail_parse_us, 0.50) / 1000.0,
        percentile_us(&mut tail_parse_us, 0.99) / 1000.0,
        percentile_us(&mut tail_total_us, 0.50) / 1000.0,
        percentile_us(&mut tail_total_us, 0.99) / 1000.0,
    );

    // 3. 1,000-turn transcript replay (~1.2 KB average per turn)
    let turn_sample = &doc50k[..1400.min(doc50k.len())];
    let mut turn_us = Vec::with_capacity(1000);
    let t_all = Instant::now();
    for _ in 0..1000 {
        let t0 = Instant::now();
        let d = parse_document(turn_sample, DEFAULT_PARSE_FLAGS);
        let _w = encode_document(&d);
        turn_us.push(t0.elapsed().as_micros());
    }
    println!(
        "[3] 1,000-Turn Replay ({} bytes/turn): total={:.1}ms, per-turn P50={:.3}ms P99={:.3}ms",
        turn_sample.len(),
        t_all.elapsed().as_secs_f64() * 1000.0,
        percentile_us(&mut turn_us, 0.50) / 1000.0,
        percentile_us(&mut turn_us, 0.99) / 1000.0,
    );

    // 4. Pathological ReDoS / Deep Nesting Stress
    let pathological: Vec<(&str, String)> = vec![
        ("10k nested [", "[".repeat(10_000)),
        ("10k alternating *_", "*_".repeat(5_000)),
        ("5k nested >", "> ".repeat(5_000) + "leaf"),
        ("10k stray $", "$ ".repeat(5_000)),
        ("10k stray ~", "~a ".repeat(3_333)),
        ("10k unclosed `", "`a ".repeat(3_333)),
        ("10k math braces", format!("$${}$$", "{".repeat(5_000))),
    ];
    println!("[4] Pathological Inputs (target < 5 ms each):");
    for (name, input) in &pathological {
        let t0 = Instant::now();
        let d = parse_document(input, DEFAULT_PARSE_FLAGS | FLAG_STREAMING);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        println!("    - {:20}: {:.2} ms ({} blocks)", name, ms, d.blocks.len());
    }

    // 5. Deterministic 5,000-case fuzzing (0 panics)
    let alphabet: &[&str] = &[
        "**", "__", "~~", "~", "`", "```rust\n", "\n```\n", "$", "$$", "\\(", "\\)", "\\[",
        "\\]", "[", "]", "(", ")", "<br>", "<kbd>", "</kbd>", "<sup>", "</sup>", "> [!NOTE]\n",
        ":::details[x]\n", "\n:::\n", "| a | b |\n| --- | --- |\n", "https://example.com/a",
        "中文，", "😀", "src/a.ts:12", "[[^cite:1|A|https://x.io]]", "\u{E200}visualize\u{E202}{\"path\":\"a.html\"}\u{E201}",
        "\\frac{a}{b}", "\\sqrt{x}", "\\sum_{i=1}^n", "\r\n", "\n\n", "- [x] ", "1. ",
    ];
    let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
    let t_fuzz = Instant::now();
    for case in 0..5_000 {
        let mut s = String::new();
        let parts = ((seed >> 8) % 24) + 1;
        for _ in 0..parts {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let idx = ((seed >> 32) as usize) % alphabet.len();
            s.push_str(alphabet[idx]);
        }
        let streaming = case % 2 == 0;
        let flags = if streaming {
            DEFAULT_PARSE_FLAGS | FLAG_STREAMING | FLAG_USER_QUOTE_CHIP
        } else {
            DEFAULT_PARSE_FLAGS | FLAG_USER_QUOTE_CHIP
        };
        let d = parse_document(&s, flags);
        let _w = encode_document(&d);
        let _e = excerpt_markdown(&s, 200, 800);
    }
    println!(
        "[5] 5,000-Case Deterministic Fuzz: 0 panics in {:.1} ms",
        t_fuzz.elapsed().as_secs_f64() * 1000.0
    );

    // 6. Syntax Highlighter Throughput & Math Layout Coverage/Latency
    let code_chunk = "pub async fn handle(req: Request<Body>) -> Result<Response, Error> {\n    // https://example.com\n    let limit = MAX_SIZE;\n    let msg = format!(\"ok\\n{}\", req.uri);\n    Ok(Response::new(msg))\n}\n";
    let code100k = code_chunk.repeat(600);
    let t_hl = Instant::now();
    let hl = highlight_doc("rust", &code100k);
    let hl_ms = t_hl.elapsed().as_secs_f64() * 1000.0;
    let mb_s = (code100k.len() as f64 / (1024.0 * 1024.0)) / (hl_ms / 1000.0);
    println!(
        "[6] 14-Role Highlighter ({} bytes, {} lines): {:.2} ms ({:.1} MB/s)",
        code100k.len(),
        hl.lines.len(),
        hl_ms,
        mb_s
    );

    let math_samples = [
        r"E = mc^2",
        r"x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}",
        r"e^{i\pi} + 1 = 0",
        r"\sum_{k=1}^{n} k^2 = \frac{n(n+1)(2n+1)}{6}",
        r"\int_{-\infty}^{\infty} e^{-x^2}\,dx = \sqrt{\pi}",
        r"\lim_{x \to 0} \frac{\sin x}{x} = 1",
        r"\begin{pmatrix} a & b \\ c & d \end{pmatrix} \begin{pmatrix} x \\ y \end{pmatrix}",
        r"f(x) = \begin{cases} x^2 & x \ge 0 \\ -x & x < 0 \end{cases}",
        r"\forall x \in \mathbb{R}, \; \exists y \in \mathbb{Z} : |x - y| \le \frac{1}{2}",
        r"\nabla \cdot \vec{E} = \frac{\rho}{\varepsilon_0}",
        r"\binom{n}{k} = \frac{n!}{k!(n-k)!}",
        r"\hat{\theta}_{\text{MLE}} = \arg\max_\theta \mathcal{L}(\theta)",
    ];
    let mut math_us = Vec::new();
    let mut supported_cnt = 0usize;
    for _ in 0..20 {
        for tex in &math_samples {
            let t0 = Instant::now();
            let sc = layout_math(tex, true);
            math_us.push(t0.elapsed().as_micros());
            if sc.supported {
                supported_cnt += 1;
            }
        }
    }
    println!(
        "[7] Offline Vector Math Layout ({} formulas x20): supported={}/{}, P50={:.3}ms P99={:.3}ms",
        math_samples.len(),
        supported_cnt / 20,
        math_samples.len(),
        percentile_us(&mut math_us, 0.50) / 1000.0,
        percentile_us(&mut math_us, 0.99) / 1000.0,
    );
}
