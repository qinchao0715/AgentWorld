// M07-B 轻量评测场景集（12 个编码/运维类任务）
// 每个场景在「干净克隆 VM」里执行：setup 准备初始文件 → reference 或 agent 解题 → check 评分。
// 脚本在 guest 内以 agent 身份、在 workdir 下执行；只用 python3/grep/sed/awk/tar/sort 等基础工具。

export const scenarios = [
  {
    id: 'hello-file',
    title: '创建指定内容的文件',
    workdir: '/home/agent/eval/hello-file',
    prompt: '在 /home/agent/eval/hello-file 目录下创建 out.txt，内容必须正好是 hello agentworld（一行）。只做这一件事。',
    setup: `mkdir -p .`,
    reference: `printf 'hello agentworld\\n' > out.txt`,
    check: `test "$(cat out.txt 2>/dev/null)" = "hello agentworld" && echo OK || { echo "out.txt 缺失或内容不符"; exit 1; }`
  },
  {
    id: 'py-sum-fix',
    title: '修复 Python 加法函数',
    workdir: '/home/agent/eval/py-sum-fix',
    prompt:
      '在 /home/agent/eval/py-sum-fix 下修复 sum.py：add(a, b) 现在错误地返回 a - b，必须改成返回 a + b。只改这一处。',
    setup: `mkdir -p .
cat > sum.py <<'PY'
def add(a, b):
    return a - b
PY`,
    reference: `cat > sum.py <<'PY'
def add(a, b):
    return a + b
PY`,
    check: `python3 -c "from sum import add; assert add(20, 22) == 42" && echo OK || { echo "add(20,22) != 42"; exit 1; }`
  },
  {
    id: 'log-count',
    title: '统计日志中的错误行数',
    workdir: '/home/agent/eval/log-count',
    prompt:
      '在 /home/agent/eval/log-count 下统计 app.log 里以 ERROR 开头的行数，把数字写入 count.txt（只要数字）。',
    setup: `mkdir -p .
printf 'INFO ok\\nERROR disk\\nINFO ok\\nERROR net\\nWARN x\\nERROR cpu\\n' > app.log`,
    reference: `grep -c '^ERROR' app.log > count.txt`,
    check: `test "$(tr -d '[:space:]' < count.txt 2>/dev/null)" = "3" && echo OK || { echo "count.txt 不是 3"; exit 1; }`
  },
  {
    id: 'json-edit',
    title: '修改 JSON 字段',
    workdir: '/home/agent/eval/json-edit',
    prompt:
      '在 /home/agent/eval/json-edit 下把 conf.json 的 port 从 8080 改成 9090，其他字段（name、debug）保持原样。',
    setup: `mkdir -p .
printf '{"name":"aw","port":8080,"debug":true}\\n' > conf.json`,
    reference: `python3 -c "import json; d=json.load(open('conf.json')); d['port']=9090; json.dump(d, open('conf.json','w'))"`,
    check: `python3 -c "import json; d=json.load(open('conf.json')); assert d['port']==9090 and d['name']=='aw' and d['debug'] is True" && echo OK || { echo "conf.json 修改不符合要求"; exit 1; }`
  },
  {
    id: 'csv-sum',
    title: 'CSV 列求和',
    workdir: '/home/agent/eval/csv-sum',
    prompt:
      '在 /home/agent/eval/csv-sum 下计算 sales.csv 里 qty 列的合计（不含表头），把结果写入 total.txt。',
    setup: `mkdir -p .
printf 'item,qty\\napple,3\\nbanana,5\\ncherry,7\\n' > sales.csv`,
    reference: `awk -F, 'NR>1{s+=$2} END{print s}' sales.csv > total.txt`,
    check: `test "$(tr -d '[:space:]' < total.txt 2>/dev/null)" = "15" && echo OK || { echo "total.txt 不是 15"; exit 1; }`
  },
  {
    id: 'tar-extract',
    title: '解压归档',
    workdir: '/home/agent/eval/tar-extract',
    prompt: '在 /home/agent/eval/tar-extract 下把 bundle.tar.gz 解压到当前目录，保持包内相对路径。',
    setup: `mkdir -p .
mkdir -p src
printf 'agentworld\\n' > src/note.txt
tar czf bundle.tar.gz src/note.txt
rm -rf src`,
    reference: `tar xzf bundle.tar.gz`,
    check: `test "$(cat src/note.txt 2>/dev/null)" = "agentworld" && echo OK || { echo "解压后路径或内容不对"; exit 1; }`
  },
  {
    id: 'dedup-sort',
    title: '去重并排序',
    workdir: '/home/agent/eval/dedup-sort',
    prompt: '在 /home/agent/eval/dedup-sort 下把 names.txt 去重并按字母升序写入 out.txt（每行一个）。',
    setup: `mkdir -p .
printf 'b\\na\\nc\\na\\nb\\n' > names.txt`,
    reference: `sort -u names.txt > out.txt`,
    check: `test "$(cat out.txt 2>/dev/null | tr '\\n' ',')" = "a,b,c," && echo OK || { echo "out.txt 不是去重升序结果"; exit 1; }`
  },
  {
    id: 'replace-port',
    title: '修改配置文件端口',
    workdir: '/home/agent/eval/replace-port',
    prompt:
      '在 /home/agent/eval/replace-port 下把 app.ini 里的 port=8080 改成 port=9090，其它行保持原样。',
    setup: `mkdir -p .
printf '[server]\\nport=8080\\nhost=0.0.0.0\\n' > app.ini`,
    reference: `sed -i 's/^port=8080$/port=9090/' app.ini`,
    check: `grep -qx 'port=9090' app.ini && grep -qx 'host=0.0.0.0' app.ini && echo OK || { echo "app.ini 端口或其它行被改坏"; exit 1; }`
  },
  {
    id: 'find-max',
    title: '找出一列数字的最大值',
    workdir: '/home/agent/eval/find-max',
    prompt: '在 /home/agent/eval/find-max 下找出 nums.txt 中的最大值，写入 max.txt（只要数字）。',
    setup: `mkdir -p .
printf '12\\n99\\n3\\n47\\n' > nums.txt`,
    reference: `sort -n nums.txt | tail -1 > max.txt`,
    check: `test "$(tr -d '[:space:]' < max.txt 2>/dev/null)" = "99" && echo OK || { echo "max.txt 不是 99"; exit 1; }`
  },
  {
    id: 'base64-decode',
    title: '解码 base64 文本',
    workdir: '/home/agent/eval/base64-decode',
    prompt:
      '在 /home/agent/eval/base64-decode 下解码 secret.b64，把原始文本写入 secret.txt。（提示：可用 python3 的 base64 模块）',
    setup: `mkdir -p .
printf 'YWdlbnR3b3JsZAo=' > secret.b64`,
    reference: `python3 -c "import base64; open('secret.txt','wb').write(base64.b64decode(open('secret.b64').read()))"`,
    check: `test "$(cat secret.txt 2>/dev/null)" = "agentworld" && echo OK || { echo "secret.txt 解码结果不对"; exit 1; }`
  },
  {
    id: 'grep-extract',
    title: '提取日志中的错误请求',
    workdir: '/home/agent/eval/grep-extract',
    prompt:
      '在 /home/agent/eval/grep-extract 下把 access.log 中状态码为 500 的行提取到 errors.txt，保持原顺序。',
    setup: `mkdir -p .
printf '200 /a\\n500 /b\\n200 /c\\n500 /d\\n' > access.log`,
    reference: `grep '^500 ' access.log > errors.txt`,
    check: `test "$(wc -l < errors.txt 2>/dev/null)" = "2" && grep -q '/b' errors.txt && grep -q '/d' errors.txt && echo OK || { echo "errors.txt 行数或内容不对"; exit 1; }`
  },
  {
    id: 'mkdir-structure',
    title: '创建目录结构并写文件',
    workdir: '/home/agent/eval/mkdir-structure',
    prompt:
      '在 /home/agent/eval/mkdir-structure 下创建目录 a/b/c，并在 c 下创建 readme.txt，内容为 ok（一行）。',
    setup: `mkdir -p .`,
    reference: `mkdir -p a/b/c
printf 'ok\\n' > a/b/c/readme.txt`,
    check: `test -d a/b/c && test "$(cat a/b/c/readme.txt 2>/dev/null)" = "ok" && echo OK || { echo "目录结构或 readme 内容不对"; exit 1; }`
  }
]
