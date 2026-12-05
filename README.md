# Visual3D Vicon 原始帧号导出

Codex 技能 `visual3d-vicon-frame-txt` 将 Visual3D 的逐试次 TXT 补上 `VICON_FRAME`，按表头里的 C3D 试次名命名，并把同名 XLSX 集中保存到 `XLSX` 子文件夹。每个工作簿保留 Visual3D 的五行表头、数据列和空白值。

## 使用

将 [技能文件夹](skills/visual3d-vicon-frame-txt) 放入 Codex 的技能目录，然后提供 CMZ 和对应的整段试次 TXT，调用 `$visual3d-vicon-frame-txt`。

命令行运行需要 Node.js。转换 XLSX 时，指定包含 `@oai/artifact-tool` 的工作区依赖目录。

```text
node skills/visual3d-vicon-frame-txt/scripts/restore-vicon-frames.cjs --cmz S04.cmz --txt .\exports --out .\corrected --xlsx --node-modules <node_modules>
```

## 原始帧号来源

完整试次 TXT 可以含有 Visual3D 导出的 `ORIGINAL_FIRST_FRAME`。也可以用 `--frames` 提供已核实的制表符分隔表，列名依次为 `trial`、`first`、`count`。其中 `trial` 使用 TXT 首行显示的 C3D 路径，`first` 是原始起始帧，`count` 是完整试次的帧数。已核实的现有 `VICON_FRAME` 可通过 `--use-existing-frames` 沿用。

CMZ 保存模型和试次。对于程序无法直接核实的帧号，先从 Visual3D 的 `PARAMETERS → VISUAL3D → ORIGINAL_FIRST_FRAME` 或原始记录取得起始帧。程序会在运行报告中列出缺少可核实帧号的试次。
