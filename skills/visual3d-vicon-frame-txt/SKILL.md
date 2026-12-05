---
name: visual3d-vicon-frame-txt
description: 给 Visual3D 导出的运动学或动力学 TXT 补上已核实的 VICON_FRAME，按表头试次名命名，并批量另存同名 XLSX。适用于用户提供 CMZ 和 Visual3D TXT 后要求补帧或整理试次文件。
---

# Visual3D TXT 原始帧号

交付每条试次的 TXT 和同名 XLSX。保留 Visual3D 五行表头、ITEM、其余信号列及数据。在 ITEM 右侧加 `VICON_FRAME`。已有该列时更新原列。以首行 C3D 路径的文件名命名，去掉 `.c3d` 并保留空格和下划线。将 XLSX 集中存入 TXT 输出目录下的 `XLSX` 子文件夹。

使用 [restore-vicon-frames.cjs](scripts/restore-vicon-frames.cjs)。通过工作区依赖工具取得 Node.js 和包含 `@oai/artifact-tool` 的 `node_modules` 路径。指定 CMZ、TXT 输入和可写的输出目录。目录里同时有重复导出时，用重复的 `--txt` 参数指定本批输入。

```text
node scripts/restore-vicon-frames.cjs --cmz <workspace.cmz> --txt <file-or-folder> --out <output-folder> --xlsx --node-modules <bundled-node-modules>
```

本机如有 S04 核对表，脚本使用 CMZ 的 SHA-256 匹配工作区版本。通用补帧可用完整试次 TXT 中的 `ORIGINAL_FIRST_FRAME`，也可用 `--frames` 指定从试次元数据或原始记录核实的 TSV。TSV 的三列为 `trial`、`first`、`count`，其中 `count` 是 Visual3D 中该完整试次的总帧数。优先提供首行显示的完整 C3D 路径。已有 `VICON_FRAME` 列且来源已核实时，可传 `--use-existing-frames` 沿用该列。

对其它 CMZ，如果当前数据缺少可核实的帧号，先尝试通过当前可用的 Visual3D 读取试次的 `PARAMETERS → VISUAL3D → ORIGINAL_FIRST_FRAME`。若只能得到裁剪后的 ITEM 或帧数，说明需要哪条试次的起始帧或原始 C3D。文件名、行号和试次顺序无法确定原始起始帧。部分区间须确认导出首行对应的工作区帧，或取得整段导出再补帧。

检查报告中的 TXT 和 XLSX 输出数量、首末帧和缺失试次。XLSX 只接收本次成功补帧的 TXT，并重新读取工作簿核对单元格。已有同名且内容不同的文件须保留，继续处理其余试次。用户只要 TXT 时可省略 `--xlsx`。
