import type { ModelSetupParams, ModelSetupProvider } from "@codant/api/model-setup-protocol";
import { setupHeading, setupFields, modelSetupChoices } from "./model-setup-state.js";
import type { SetupStep, ModelSetupView, SetupNotice } from "./model-setup-state.js";
import { ModelSetupInput } from "./model-setup-input.js";
import { ModelSetupRequests } from "./model-setup-requests.js";
import type { ModelSetupTransport } from "./daemon-model-setup.js";

type TestModel = Extract<ModelSetupParams, { action: "test" }>["model"];
/** Local navigation and private input only; daemon receipts own every fact and save qualification. */
export class ModelSetupController {
  readonly requests: ModelSetupRequests;
  #input = new ModelSetupInput();
  #step: SetupStep = "providers";
  #open = false;
  #owner: object = {};
  #selected = 0;
  #scroll = 0;
  #followSelection = false;
  #fieldOwner: object = {};
  #working = false;
  #cause: unknown;
  #refreshFailure: unknown;
  readonly #saved = new Set<string>();
  #notice: SetupNotice | undefined;
  #provider: ModelSetupProvider | undefined;
  #wire: Extract<ModelSetupParams, { action: "create" }>["provider"] & { kind: "custom" } = {
    kind: "custom",
    wire: "openai-chat-completions",
    baseUrl: "",
    auth: "credential",
  };
  #model: TestModel = { id: "" };
  #vision = false;
  #alias = "";
  #default = false;
  #storage: "auth-file" | "keyring" = "auth-file";
  #providerPages: (string | undefined)[] = [undefined];
  #modelPages: (string | undefined)[] = [undefined];
  readonly #actions = new Set<Promise<void>>();
  #closing: Promise<void> | undefined;
  readonly #text = (chinese: string, english: string): string => (this.ascii ? english : chinese);
  constructor(
    source: ModelSetupTransport,
    private readonly changed: () => void,
    private readonly onSaved?: () => Promise<void>,
    private ascii = false,
  ) {
    this.requests = new ModelSetupRequests(source, () => this.#publish(), this.#text);
  }
  get open(): boolean {
    return this.#open;
  }
  toggleLanguage(): void {
    this.ascii = !this.ascii;
    this.#publish();
  }
  #publish(): void {
    this.#owner = {};
    this.changed();
  }
  bind(source: ModelSetupTransport): void {
    this.requests.bind(source);
  }
  #go(step: SetupStep, initial = ""): void {
    this.#step = step;
    this.#selected = 0;
    this.#scroll = 0;
    this.#followSelection = false;
    this.#fieldOwner = {};
    this.#notice = undefined;
    this.#input.begin(
      step === "secret",
      initial,
      step === "secret" ? 16_384 : step === "endpoint" ? 2048 : 512,
    );
    this.#publish();
  }
  #freshDraft(): boolean {
    if (
      this.requests.draftId !== undefined ||
      this.requests.busy ||
      this.requests.unknown ||
      this.#cause !== undefined
    )
      return false;
    this.#provider = undefined;
    this.#wire = {
      kind: "custom",
      wire: "openai-chat-completions",
      baseUrl: "",
      auth: "credential",
    };
    this.#model = { id: "" };
    this.#vision = false;
    this.#alias = "";
    this.#default = false;
    this.#storage = "auth-file";
    this.#providerPages = [undefined];
    this.#modelPages = [undefined];
    this.#go("providers");
    return true;
  }
  async show(): Promise<void> {
    this.#open = true;
    if (this.requests.draftId !== undefined) {
      await this.recheck();
      return;
    }
    if (this.#working || !this.#freshDraft()) return;
    await this.requests.loadProviders();
  }
  get view(): ModelSetupView {
    const snapshot = this.requests.snapshot;
    const text = this.#text;
    const details = [
      text(
        "当前终端首配 · 原会话、草稿、附件与任务保留",
        "Setup in this terminal. Existing sessions, drafts, attachments and tasks are retained.",
      ),
    ];
    if (this.#refreshFailure !== undefined)
      details.push(
        text(
          "配置已保存；当前会话模型读取未确认，可用/model只读核实。",
          "Configuration saved. Use /model to check the current session model.",
        ),
      );
    if (snapshot === undefined && this.requests.draftId)
      details.push(
        text(`原草稿ID：${this.requests.draftId}`, `Original draft ID: ${this.requests.draftId}`),
      );
    if (
      (this.requests.unknown || this.requests.busy) &&
      this.requests.operationId &&
      this.requests.operationId !== snapshot?.operation?.operationId
    )
      details.push(
        text(
          `待确认操作ID：${this.requests.operationId}`,
          `Pending operation ID: ${this.requests.operationId}`,
        ),
      );
    if (!this.requests.source.ready || !this.requests.source.supported)
      details.push(
        text(
          "等待支持首配的daemon连接；未发送或重放保存。",
          "Waiting for a daemon that supports setup. No save was sent or retried.",
        ),
      );
    if (snapshot !== undefined) {
      const t = snapshot.target;
      details.push(
        text(`服务：${t.provider} · ${t.source}`, `Provider: ${t.provider} / ${t.source}`),
        text(`目的端点：${t.baseUrl}`, `Endpoint: ${t.baseUrl}`),
        text(`协议：${t.wire} · 鉴权：${t.auth}`, `Protocol: ${t.wire} / Auth: ${t.auth}`),
        text(`配置来源：${t.configSource}`, `Config source: ${t.configSource}`),
        text(
          `草稿ID：${snapshot.draftId} · revision ${snapshot.revision}`,
          `Draft ID: ${snapshot.draftId} / revision ${snapshot.revision}`,
        ),
      );
      if (snapshot.operation)
        details.push(
          text(
            `操作ID：${snapshot.operation.operationId}`,
            `Operation ID: ${snapshot.operation.operationId}`,
          ),
          text(
            `操作：${snapshot.operation.action} · ${snapshot.operation.status} · ${snapshot.operation.settled ? "已收束" : "关闭待确认"}`,
            `Operation: ${snapshot.operation.action} / ${snapshot.operation.status} / ${snapshot.operation.settled ? "settled" : "closure unconfirmed"}`,
          ),
        );
      // The daemon uses auth on a matching failed commit only for a read-only file
      // when the original credential operation left both storage and reference unchanged.
      const readonlyCommit =
        !this.requests.unknown &&
        snapshot.error?.code === "auth" &&
        snapshot.commit?.status === "failed" &&
        snapshot.commit.configPublished === false &&
        snapshot.commit.orphanCredential === false &&
        snapshot.operation?.action === "commit" &&
        snapshot.operation.status === "failed" &&
        snapshot.operation.settled &&
        snapshot.operation.operationId === snapshot.commit.commitId &&
        snapshot.operation.operationId === this.requests.operationId;
      if (readonlyCommit)
        details.push(
          text("保存失败：认证文件为只读。", "Save failed. The auth file is read-only."),
          text("本次未修改凭证或配置。", "Credentials and configuration were unchanged."),
        );
      else if (snapshot.error)
        details.push(
          text("操作失败：", "Operation failed: ") +
            snapshot.error.code +
            text(" · ", " / ") +
            (snapshot.commit?.configPublished === "unknown"
              ? text(
                  "配置发布结果未知，按原ID核查",
                  "Config publication unconfirmed. Check the original ID.",
                )
              : snapshot.commit?.configPublished === true
                ? text("配置已发布", "Configuration published")
                : snapshot.commit?.configPublished === false
                  ? text("原配置未发布", "Configuration not published")
                  : text("尚未保存配置", "Configuration not saved")),
        );
    }
    if (this.requests.unknown)
      details.push(
        text(
          "结果未确认：按r查询原ID，不重发、不清除凭证。",
          "Result unconfirmed. Press r to check the original ID. Do not retry or clear credentials.",
        ),
      );
    if (this.#step === "result" && this.requests.unknown && snapshot?.commit === null)
      details.push(
        text(
          "配置发布结果未知，可能已发布；按原提交ID核查。",
          "Configuration may have been published. Check the original save ID.",
        ),
      );
    const notice = this.#notice ?? this.requests.notice;
    if (notice) details.push(text(...notice));
    if (this.#step === "providers")
      details.push(
        text("daemon配置：", "Daemon config: ") +
          (this.requests.providers?.configSource ?? text("尚未确认", "unconfirmed")),
        text(
          `完整分页目录：本页${this.requests.providers?.providers.length ?? 0}项 / 总计${this.requests.providers?.total ?? 0}项`,
          `Providers on this page: ${this.requests.providers?.providers.length ?? 0} / ${this.requests.providers?.total ?? 0} total`,
        ),
      );
    if (this.#step === "models")
      details.push(
        text(
          "目录只说明服务可见；不证明加载、窗口或能力。可手填准确型号。",
          "Catalog entries do not confirm availability, limits or capabilities. You can enter the exact model ID.",
        ),
        text(
          `本页${this.requests.models?.models.length ?? 0}项 / 总计${this.requests.models?.total ?? 0}项`,
          `Models on this page: ${this.requests.models?.models.length ?? 0} / ${this.requests.models?.total ?? 0} total`,
        ),
      );
    if (this.#step === "context")
      details.push(
        text(
          "输入明确窗口（至少1024）；留空使用现有保守预算，服务窗口仍未验证。",
          "Enter at least 1024, or leave blank for the conservative default. The provider limit is unverified.",
        ),
      );
    if (this.#step === "output")
      details.push(
        text(
          "输出可能含思考；按服务型号上限设置正整数，留空沿后台默认。",
          "Output may include reasoning. Enter a positive limit or leave blank for the daemon default.",
        ),
      );
    if (this.#step === "secret")
      details.push(
        text(
          "字符与粘贴均隐藏；尚未保存到认证文件或系统凭证库。",
          "Typing and pasted text are hidden. The credential has not been saved to disk or keyring.",
        ),
      );
    if (["review", "save", "result"].includes(this.#step)) {
      details.push(
        text("型号：", "Model: ") + this.#model.id,
        text("上下文：", "Context: ") +
          (this.#model.contextWindow ?? text("保守默认", "conservative default")) +
          text(" · 输出：", " / Output: ") +
          (this.#model.maxOutputTokens ?? text("默认", "default")),
        text("Chat字段：", "Chat field: ") +
          (this.#model.chatMaxTokensField ?? text("默认", "default")),
        text("图片检测：", "Image check: ") +
          (this.#vision
            ? text("额外固定图片", "built-in image")
            : text("未选择，不声明图片能力", "off; image capability will not be declared")),
      );
      for (const check of snapshot?.checks ?? [])
        details.push(
          [
            `${check.check}: ${check.status}`,
            `${check.latencyMs}ms`,
            ...(check.failureCode ? [check.failureCode] : []),
          ].join(text(" · ", " / ")),
        );
    }
    if (this.#step === "review")
      details.push(
        text(
          "点击测试将调用固定普通/流式/工具协议/JSON四项；不上传项目内容、不执行工具。",
          "Run plain, streaming, tool protocol and JSON checks. They do not send project content or execute tools.",
        ),
      );
    const storageDescription =
      this.#storage === "auth-file"
        ? text(
            "认证文件（明文；请保护文件及旧备份）",
            "auth file (plaintext; protect this file and old backups)",
          )
        : text("系统凭证库（不可用则失败，不降级）", "system keyring (fails without a fallback)");
    if (this.#step === "save")
      details.push(
        text("别名：", "Alias: ") +
          this.#alias +
          text(" · ", " / ") +
          (this.#default
            ? text("显式设为全局默认", "set as global default")
            : text("不改变全局默认", "keep the existing global default")),
        snapshot?.credential === "provided"
          ? text("新凭证存储：", "New credential storage: ") + storageDescription
          : snapshot?.credential === "configured"
            ? text(
                "凭证：复用原连接已有受保护来源，不写新凭证。",
                "Credential: reuse the original source. No new credential will be written.",
              )
            : snapshot?.credential === "none"
              ? text(
                  "凭证：此服务明确无需凭证，不写新凭证。",
                  "This service does not require a credential. No credential will be written.",
                )
              : text("凭证来源尚未确认。", "Credential source unconfirmed."),
        snapshot?.credential === "provided"
          ? text(
              "新连接使用新ID，仅新凭证分节；发布结果不明不重放。",
              "The new connection has its own ID and credential entry. An unconfirmed save will not be retried.",
            )
          : text("发布结果不明不重放。", "An unconfirmed save will not be retried."),
      );
    const commit = snapshot?.commit;
    if (commit)
      details.push(
        text("提交ID：", "Save ID: ") + commit.commitId,
        text(
          `保存：${commit.status} · 配置发布：${String(commit.configPublished)}`,
          `Save: ${commit.status} / Config published: ${String(commit.configPublished)}`,
        ),
        commit.configPublished === "unknown"
          ? text(
              "配置发布结果未知，按原ID核查",
              "Config publication unconfirmed. Check the original ID.",
            )
          : commit.configPublished
            ? text("配置已发布", "Configuration published")
            : text("原配置未发布", "Configuration not published"),
        text("新凭证关联：", "New credential: ") +
          (commit.orphanCredential === "unknown"
            ? text("未确认", "unconfirmed")
            : commit.orphanCredential
              ? text("孤立保留", "unlinked and retained")
              : text("无已知孤立凭证", "no known unlinked credential")),
      );
    const choices = modelSetupChoices({
      step: this.#step,
      ascii: this.ascii,
      snapshot,
      unknown: this.requests.unknown,
      providers: this.requests.providers,
      models: this.requests.models,
      provider: this.#provider,
      providerPages: this.#providerPages.length,
      modelPages: this.#modelPages.length,
    });
    return {
      owner: this.#owner,
      step: this.#step,
      ascii: this.ascii,
      heading: this.#text("模型首配 · ", "Model setup - ") + setupHeading(this.#step, this.ascii),
      details,
      choices,
      selected: Math.min(this.#selected, Math.max(0, choices.length - 1)),
      scroll: this.#scroll,
      followSelection: this.#followSelection,
      available:
        this.requests.source.ready &&
        this.requests.source.supported &&
        this.requests.source.isCurrent(),
      busy: this.#working || this.requests.busy,
      field: setupFields.has(this.#step)
        ? {
            owner: this.#fieldOwner,
            label: setupHeading(this.#step, this.ascii),
            display: this.#input.display(this.ascii),
          }
        : undefined,
    };
  }
  move(delta: number): void {
    this.#followSelection = true;
    this.#selected = Math.max(0, Math.min(this.view.choices.length - 1, this.#selected + delta));
    this.#publish();
  }
  scroll(delta: number, total: number, capacity: number): void {
    this.#followSelection = false;
    this.#scroll = Math.max(0, Math.min(Math.max(0, total - capacity), this.#scroll + delta));
    this.#publish();
  }
  edit(
    kind: "insert" | "backspace" | "delete" | "left" | "right" | "home" | "end",
    text = "",
  ): void {
    if (
      !setupFields.has(this.#step) ||
      this.#working ||
      this.requests.busy ||
      this.requests.unknown
    )
      return;
    if (kind === "insert") {
      if (!this.#input.insert(text))
        this.#notice = [
          "输入含控制字符或超过本字段上限；整段未接收。",
          "Input rejected because it contains control characters or exceeds the field limit.",
        ];
    } else if (kind === "backspace") this.#input.backspace();
    else if (kind === "delete") this.#input.deleteForward();
    else this.#input.move(kind);
    this.#publish();
  }
  act(id: string): Promise<void> {
    if (this.#working || (this.requests.busy && id !== "query" && id !== "cancel"))
      return Promise.resolve();
    const original = this.#act(id);
    this.#actions.add(original);
    void original.then(
      () => this.#actions.delete(original),
      (cause: unknown) => {
        this.#cause = cause;
      },
    );
    return original;
  }
  async #act(id: string): Promise<void> {
    this.#working = true;
    this.#publish();
    try {
      if (id.startsWith("provider:")) {
        this.#provider = this.requests.providers?.providers[Number(id.slice(9))];
        if (
          this.#provider &&
          (await this.requests.create({ kind: "existing", provider: this.#provider.provider }))
        )
          this.#go("target");
      } else if (id === "custom") {
        this.#provider = undefined;
        this.#go("wire");
      } else if (
        ["openai-chat-completions", "anthropic-messages", "openai-responses"].includes(id)
      ) {
        this.#wire.wire = id as ModelSetupProvider["wire"];
        this.#go("endpoint");
      } else if (id === "authKey" || id === "authNone") {
        this.#wire.auth = id === "authNone" ? "none" : "credential";
        if (await this.requests.create(this.#wire)) this.#go("target");
      } else if (id === "targetConfirmed") {
        if (this.requests.snapshot?.target.auth === "none") {
          await this.#credential({ kind: "none" });
        } else this.#go("credential");
      } else if (id === "newKey") this.#go("secret");
      else if (id === "configured") {
        await this.#credential({ kind: "configured" });
      } else if (id === "field") await this.#field();
      else if (id === "discover") {
        this.requests.models = undefined;
        this.#modelPages = [undefined];
        if (await this.requests.write({ action: "discover" })) await this.requests.loadModels();
        this.#go("models");
      } else if (id.startsWith("model:")) {
        const model = this.requests.models?.models[Number(id.slice(6))];
        if (model) {
          this.#model = { id: model };
          this.#go("context");
        }
      } else if (id === "manual") this.#go("model", this.#model.id);
      else if (["max_tokens", "max_completion_tokens", "chatDefault"].includes(id)) {
        if (id === "chatDefault") delete this.#model.chatMaxTokensField;
        else this.#model.chatMaxTokensField = id as "max_tokens" | "max_completion_tokens";
        this.#go("vision");
      } else if (id === "visionYes" || id === "visionNo") {
        this.#vision = id === "visionYes";
        this.#go("review");
      } else if (id === "test") {
        await this.requests.write({ action: "test", model: this.#model, vision: this.#vision });
        this.#go("review");
      } else if (id === "tested" && this.requests.snapshot?.canCommit)
        this.#go("alias", this.#alias || this.#model.id);
      else if (id === "defaultYes" || id === "defaultNo") {
        this.#default = id === "defaultYes";
        this.#go(this.requests.snapshot?.credential === "provided" ? "storage" : "save");
      } else if (id === "auth-file" || id === "keyring") {
        this.#storage = id;
        this.#go("save");
      } else if (id === "review") this.#go("review");
      else if (id === "commit") {
        await this.requests.write({
          action: "commit",
          alias: this.#alias,
          makeDefault: this.#default,
          ...(this.requests.snapshot?.credential === "provided" ? { storage: this.#storage } : {}),
        });
        this.#go("result");
        await this.#refreshSaved();
      } else if (id === "query") await this.recheck();
      else if (id === "done" || id === "cancel") await this.dismiss();
      else if (id === "another") {
        this.requests.reset();
        if (this.#freshDraft()) await this.requests.loadProviders();
      } else if (id === "reload") {
        this.#providerPages = [undefined];
        await this.requests.loadProviders();
      } else if (id === "providerNext" || id === "providerPrev") {
        if (id === "providerNext" && this.requests.providers?.nextCursor)
          this.#providerPages.push(this.requests.providers.nextCursor);
        else if (id === "providerPrev" && this.#providerPages.length > 1) this.#providerPages.pop();
        await this.requests.loadProviders(this.#providerPages.at(-1));
        this.#selected = 0;
      } else if (id === "modelNext" || id === "modelPrev") {
        if (id === "modelNext" && this.requests.models?.nextCursor)
          this.#modelPages.push(this.requests.models.nextCursor);
        else if (id === "modelPrev" && this.#modelPages.length > 1) this.#modelPages.pop();
        await this.requests.loadModels(this.#modelPages.at(-1));
        this.#selected = 0;
      }
    } catch (cause) {
      this.#cause = cause;
      this.#notice = [
        "首配未完成；当前提交结果与原操作ID保留，请查询或取消。",
        "Setup incomplete. Check or cancel the original operation. Its ID and result are retained.",
      ];
    } finally {
      this.#working = false;
      this.#publish();
    }
  }
  async #field(): Promise<void> {
    const value = this.#input.read(),
      text = value.trim();
    switch (this.#step) {
      case "endpoint":
        if (text) {
          this.#wire.baseUrl = text;
          this.#go("auth");
        }
        break;
      case "secret":
        if (value) await this.#credential({ kind: "provided", secret: value });
        break;
      case "model":
        if (text) {
          this.#model = { id: text };
          this.#go("context");
        }
        break;
      case "context":
      case "output": {
        const number = text === "" ? undefined : Number(text);
        if (
          number !== undefined &&
          (!Number.isSafeInteger(number) || number < (this.#step === "context" ? 1024 : 1))
        ) {
          this.#notice = [
            "请输入范围内的正整数，或留空沿默认。",
            "Enter a positive integer within range, or leave blank to use the default.",
          ];
          break;
        }
        if (this.#step === "context") {
          this.#model.contextWindow = number;
          this.#go("output");
        } else {
          this.#model.maxOutputTokens = number;
          this.#go(
            this.requests.snapshot?.target.wire === "openai-chat-completions" ? "chat" : "vision",
          );
        }
        break;
      }
      case "alias":
        if (text) {
          this.#alias = text;
          this.#go("default");
        }
        break;
    }
  }
  async #credential(
    credential: Extract<ModelSetupParams, { action: "credential" }>["credential"],
  ): Promise<void> {
    const original = this.requests.write({ action: "credential", credential });
    this.#input.clear();
    const accepted = await original;
    const snapshot = this.requests.snapshot;
    if (
      accepted &&
      snapshot?.credential === credential.kind &&
      snapshot.operation?.settled === true &&
      snapshot.operation.status === "completed"
    )
      this.#go("models");
    else this.#go("credential");
  }
  async recheck(): Promise<void> {
    if (!(await this.requests.query())) return;
    const snapshot = this.requests.snapshot;
    if (snapshot?.commit) {
      this.#go("result");
      await this.#refreshSaved();
    } else if (snapshot?.status === "cancelled") {
      this.#input.clear();
      this.requests.reset();
      this.#open = false;
    } else if (snapshot?.status === "tested" || snapshot?.operation?.action === "test")
      this.#go("review");
    else if (this.#step === "providers" && snapshot) this.#go("target");
    else if (this.#step === "credential" && snapshot?.credential !== "missing") this.#go("models");
    else if (snapshot?.operation?.action === "discover" && snapshot.operation.settled) {
      await this.requests.loadModels();
      this.#go("models");
    }
    this.#publish();
  }
  async dismiss(): Promise<void> {
    if (await this.requests.cancel()) {
      await this.#refreshSaved();
      this.#input.clear();
      this.requests.reset();
      this.#open = false;
      this.#publish();
    }
  }
  async #refreshSaved(): Promise<void> {
    const commit = this.requests.snapshot?.commit;
    if (
      commit?.status !== "committed" ||
      commit.configPublished !== true ||
      this.#saved.has(commit.commitId)
    )
      return;
    this.#saved.add(commit.commitId);
    try {
      await this.onSaved?.();
      this.#refreshFailure = undefined;
    } catch (cause) {
      this.#refreshFailure = cause;
    }
    this.#publish();
  }
  close(): Promise<void> {
    return (this.#closing ??= (async () => {
      if (this.#cause !== undefined)
        throw new Error(
          this.#text(
            "首配原控制流程未确认；保留原原因与操作。",
            "Setup closure unconfirmed. The original operation is retained.",
          ),
          { cause: this.#cause },
        );
      await this.requests.close();
      await Promise.all([...this.#actions]);
      this.#input.clear();
      this.#open = false;
    })());
  }
}
