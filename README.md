# 巡映字幕交班台

离线核对合成的字幕与巡映场次，生成可复算的放映包。项目不含真实影片或其字幕。需要 Node.js 22 和锁定的 TypeScript 构建工具。

```sh
npm ci
npm run build
npm test
npm run acceptance
```

## 制作与检查材料

```sh
npm start -- author --script samples/script.json --output /tmp/our-show.vtt
```

把上一步结果里的 `asset` 对象保存为字幕身份证明文件（例如 `/tmp/track.json`）。后续命令用它核对原件大小、摘要、影片、语种和版本。可以用 `script` 把完整字幕导回可编辑的 JSON。

```sh
npm start -- compare --file /tmp/our-show.vtt --track /tmp/track.json --widths 1,127,4096
npm start -- quality --file /tmp/our-show.vtt --track /tmp/track.json --registry samples/registry.json --show First
npm start -- deliver --file /tmp/our-show.vtt --track /tmp/track.json --registry samples/registry.json --show First --output /tmp/delivery.json
npm start -- verify --file /tmp/our-show.vtt --track /tmp/track.json --registry samples/registry.json --show First --delivery /tmp/delivery.json
```

## 安全带表与画面落位

巡回放映同一部影片时，画面段落可能叠有节目自己的双语地名条，不同段落的空白行也不同。工作人员另带的**安全带表**按影片相对毫秒逐段登记：场地网格沿用登记里的 `lines` 行，行号自上而下发 1；`occupied` 是被原画面占用、字幕必须避开的行。表与场次按 `film` + `venue` 归属，段间不得重叠，相邻可接；可选的 `top`、`bottom` 是表上声明的上/下缘连续可留行数，会与 `occupied` 的几何互相核对。

```sh
npm start -- belt --file /tmp/our-show.vtt --track /tmp/track.json --registry samples/registry.json \
  --show First --belt samples/belt.json --output /tmp/belt-report.json
```

`belt` 对排期后的每个可见片段给出实际落位 `line`、决策（`keep` 保持原位置 / `relocate` 整体改位 / `blocked` 无合规位置）、偏好行、逐段 `feasible` 起点与碰撞行、跨越画面变化的边界、未覆盖缺口和出处段号。一条字幕在整个可见片段内只有一个落位，跨越画面变化时取所有相交段可行起点的交集，因此不会在一句话显示中途无理由跳动；切块读取字幕或把表带段任意切开、重排，最终行位不变。

- 表带晚到或不带 `--belt` 时，`belt` 仍回算当前原字幕的登记/默认位置（`table:null`），但不产生画面保证；表带未覆盖全部字幕区间时 `complete:false`，缺口逐段列出。
- `deliver` 增加 `--belt` 后，放映 VTT 写入复算后的实际 `line`（文字与时间不改写），回执 `proof.belt` 记录表带编号、版本与摘要，`chosen[].placement` 和 `chosen[].belt.segments` 写出实际落位与出处。覆盖不完整或存在 `blocked` 字幕时拒绝出包（`belt_incomplete` / `belt_placement`）。
- 核回旧场地已交付包时，用当时的同一份表带：`verify ... --delivery /tmp/delivery.json --belt /path/to/then-belt.json`。带表带出具的包缺少 `--belt` 会报 `belt_required`；换用后来的画面限制复算会因内容/回执不符被拒。

表带格式（`samples/belt.json` 为完整示例）：

```json
{
  "schema": 1,
  "id": "river-village-belt",
  "film": "River",
  "venue": "village",
  "version": "belt-v1",
  "segments": [
    {"id": "place-name", "start": 15000, "end": 20000, "occupied": [3], "note": "双语地名条"}
  ]
}
```

## 输入格式

每个原件是一个 UTF-8 WebVTT 子集。开头签名之后需要一行空白，句首字幕编号可以省略。时标用毫秒，可使用 `line` 和 `align`，行内显示支持 b、i 和 u。允许 LF 和 CRLF，每条字幕的时间范围采用半开边界。NOTE 可阅读但不进入放映内容。项目保留原始字节区间，播放展示的文字已经解开实体并按 NFC 规范化。

访问时标有影片相对值和由场次登记推算的绝对值。分配的静默范围切掉相交部分，剩余的片段仍按场地规则复核。影片长度、最大行数、字符宽度、最短间隔与阅读速度均从现场登记读取。宽度按用户可见文字单元计算。坏文件可在 `inspect --partial yes` 下看已闭合的前缀，用于排查。材料整体未通过时不能生成放映包。

`preview`、`blackout` 和 `density` 用于班前检查；`show-diff` 比较同一影片在两个场地的实际变化，`variants` 对比同一语种的两个独立字幕版本。通过 `evidence --cue` 可核对完整原件和原字节，`locate` 可以根据字节范围找到字幕条。 `library` 扫描同目录素材并给出逐场反馈。 `circuit` 和 `agenda` 分别核对现场岗位排期及复查标记。 `belt` 按安全带表逐段核对画面占用并给出实际落位与出处，`deliver`/`verify` 可带表带出包和按当时限制核回。

`release` 按指定场次列表逐场查资格，支持全部一起交付或独立可交付方式，由 `release-check` 对账。报告和放映包只写新路径。回执摘要用来复算内容一致性，不能用作身份认证。
