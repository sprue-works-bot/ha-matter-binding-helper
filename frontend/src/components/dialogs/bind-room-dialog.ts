/**
 * BindRoomDialog component
 *
 * Binds a switch to the lights in its room in one step: pick the switch, check
 * the lights, see what will change, confirm. Then it shows how each light and the
 * switch did, and offers to retry what failed.
 */

import { LitElement, html, css, nothing, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { buttonStyles, stateStyles } from "../../styles/shared-styles";
import { dialogBaseStyles } from "../../styles/dialog-styles";
import {
  EVENT_GROUP_PROGRESS,
  type Binding,
  type GroupProgressEvent,
  type HomeAssistant,
  type MatterGroup,
  type MatterNode,
} from "../../types";
import {
  describeTargets,
  endpointKey,
  findRoomLights,
  findSwitches,
  joinNames,
  lightsToBind,
  planRoomBinding,
  type RoomBindingPlan,
  type RoomLight,
  type SwitchOption,
} from "../../room-binding-logic";
import {
  applyProgress,
  applyResult,
  lightNote,
  loseRun,
  retryOptions,
  retryRequest,
  startRetry,
  startRun,
  type RetryTarget,
  type RoomBindingRun,
  type RowStatus,
  type RunRow,
} from "../../room-binding-run";
import * as api from "../../api";

/**
 * Errors that mean the command never started: the integration's own, then Home
 * Assistant's. After any other the devices may have changed.
 */
const NOTHING_CHANGED = [
  "invalid_request",
  "client_unavailable",
  "device_unavailable",
  "device_error",
  "not_found",
  "invalid_format",
  "unauthorized",
  "unknown_command",
];

const STATUS_ICONS: Record<RowStatus, { icon: string; label: string }> = {
  waiting: { icon: "○", label: "Waiting" },
  working: { icon: "", label: "Working" },
  done: { icon: "✓", label: "Done" },
  failed: { icon: "✗", label: "Failed" },
};

const plural = (count: number) => `${count} light${count === 1 ? "" : "s"}`;

/** Home Assistant rejects with `{ code, message }`, a lost connection with a number. */
function readError(err: unknown): { code: unknown; message: string } {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  return {
    code,
    message: typeof message === "string" ? message : `Error ${String(err)}`,
  };
}

/**
 * Dialog that binds a switch to a room's lights.
 *
 * @fires close - { changed: boolean }, whether devices may have changed
 * @fires open-device - { deviceId: string }, to set a switch's room
 */
@customElement("matter-bind-room-dialog")
export class BindRoomDialog extends LitElement {
  static styles = [
    buttonStyles,
    stateStyles,
    dialogBaseStyles,
    css`
      :host {
        display: contents;
      }
      .dialog {
        box-sizing: border-box;
        min-width: 0;
        width: 520px;
      }
      h3,
      label.field {
        display: block;
        font-size: 13px;
        font-weight: 500;
        margin: 20px 0 4px;
        color: var(--primary-text-color);
      }
      label.field:first-child {
        margin-top: 0;
      }
      select,
      input[type="text"] {
        width: 100%;
        box-sizing: border-box;
        padding: 8px;
        border: 1px solid var(--divider-color, #e0e0e0);
        border-radius: 4px;
        background: var(--card-background-color);
        color: var(--primary-text-color);
        font-size: 14px;
        font-family: inherit;
      }
      .hint {
        font-size: 13px;
        color: var(--secondary-text-color);
        margin-top: 4px;
        line-height: 1.4;
      }
      ul {
        list-style: none;
        margin: 0;
        padding: 0;
      }
      li,
      li > label {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      li {
        min-height: 40px;
        padding: 6px 0;
        border-bottom: 1px solid var(--divider-color, #e0e0e0);
        color: var(--primary-text-color);
      }
      li > label {
        flex: 1;
        cursor: pointer;
      }
      input[type="checkbox"] {
        width: 18px;
        height: 18px;
        margin: 0;
        flex: none;
      }
      .name {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
      }
      .status {
        width: 20px;
        flex: none;
        text-align: center;
        color: var(--secondary-text-color);
      }
      .status.done {
        color: var(--success-color, #4caf50);
      }
      .status.failed {
        color: var(--error-color, #f44336);
      }
      .status .loading-spinner {
        box-sizing: border-box;
        margin: 0 auto;
      }
      .changes {
        background: var(--secondary-background-color);
        border-radius: 6px;
        padding: 12px 16px;
        margin-top: 20px;
        font-size: 14px;
        color: var(--primary-text-color);
      }
      .changes h3 {
        margin: 0 0 8px;
      }
      dl {
        display: grid;
        grid-template-columns: max-content 1fr;
        gap: 6px 12px;
        margin: 0;
      }
      dt {
        color: var(--secondary-text-color);
      }
      dd {
        margin: 0;
        overflow-wrap: anywhere;
      }
      .error {
        margin: 16px 0 0;
      }
      .btn-small {
        padding: 5px 12px;
        font-size: 13px;
      }
      @media (max-width: 480px) {
        .dialog {
          padding: 16px;
          max-width: 95vw;
        }
      }
    `,
  ];

  @property({ attribute: false })
  hass!: HomeAssistant;

  /** Whether the dialog is open */
  @property({ type: Boolean })
  open = false;

  @property({ attribute: false })
  nodes: MatterNode[] = [];

  /** Endpoint key of the chosen switch */
  @state() private _sourceKey: string | null = null;
  /** The chosen switch's bindings, once they have been read */
  @state() private _bindings: Binding[] | null = null;
  /** Read along with them: the panel's own list can be old */
  @state() private _groups: MatterGroup[] = [];
  /** What the user checked or unchecked, by endpoint key */
  @state() private _choices: ReadonlyMap<string, boolean> = new Map();
  @state() private _groupName = "";
  @state() private _error = "";
  /** Set once the user has confirmed */
  @state() private _run: RoomBindingRun | null = null;

  private _loadSeq = 0;

  protected willUpdate(changed: PropertyValues<this>) {
    const hasNewNodes = changed.has("nodes") && this._sourceKey === null;
    if (this.open && (changed.has("open") || hasNewNodes)) {
      const switches = findSwitches(this.nodes);
      const first =
        switches.find((s) =>
          findRoomLights(this.nodes, s).some((light) => light.suggested)
        ) ?? switches[0];
      this._run = null;
      this._choose(first);
    }
  }

  private get _source(): SwitchOption | undefined {
    return findSwitches(this.nodes).find(
      (s) => endpointKey(s) === this._sourceKey
    );
  }

  /** Start over with a switch, and read its bindings. */
  private _choose(source: SwitchOption | undefined) {
    this._sourceKey = source ? endpointKey(source) : null;
    this._bindings = null;
    this._choices = new Map();
    this._groupName = source?.area ?? "";
    this._error = "";
    if (source) void this._loadBindings(source);
  }

  private async _loadBindings(source: SwitchOption) {
    const seq = ++this._loadSeq;
    try {
      const [{ bindings }, { groups }] = await Promise.all([
        api.listBindings(this.hass, source.node_id, source.endpoint_id),
        api.listGroups(this.hass),
      ]);
      if (seq !== this._loadSeq) return;
      this._bindings = bindings;
      this._groups = groups;
    } catch (err) {
      if (seq === this._loadSeq) {
        this._error = `Couldn't read the switch's bindings: ${readError(err).message}`;
      }
    }
  }

  render() {
    if (!this.open) return nothing;
    return html`
      <div class="dialog-overlay" @click=${this._handleClose}>
        <div
          class="dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="title"
          @click=${(e: Event) => e.stopPropagation()}
        >
          ${this._run ? this._renderRun(this._run) : this._renderChoice()}
        </div>
      </div>
    `;
  }

  /** Names what bindings point at. */
  private _describe(bindings: Binding[]): string {
    return joinNames(describeTargets(bindings, this.nodes, this._groups));
  }

  private _renderError() {
    return this._error
      ? html`<div class="error" role="alert">${this._error}</div>`
      : nothing;
  }

  // --- choosing ---------------------------------------------------------------

  private _renderChoice() {
    const switches = findSwitches(this.nodes);
    const source = this._source;
    const plan = source
      ? planRoomBinding({
          nodes: this.nodes,
          groups: this._groups,
          bindings: this._bindings ?? [],
          source,
          choices: this._choices,
        })
      : null;
    const isReady =
      plan !== null &&
      this._bindings !== null &&
      plan.checked.length > 0 &&
      (plan.group !== null || this._groupName.trim() !== "");

    return html`
      <div class="dialog-header" id="title">Bind a switch to a room</div>
      ${source && plan
        ? html`
            <label class="field" for="switch">Switch</label>
            <select id="switch" @change=${this._handleSwitchChange}>
              ${switches.map(
                (s) => html`
                  <option
                    value=${endpointKey(s)}
                    ?selected=${endpointKey(s) === this._sourceKey}
                  >
                    ${s.name} (${s.area ?? "no room"})
                  </option>
                `
              )}
            </select>
            ${source.area === null
              ? this._renderNoRoom(source)
              : plan.lights.length === 0
                ? html`
                    <p class="hint">
                      There are no other Matter lights in ${source.area}.
                    </p>
                  `
                : this._renderLights(source, plan)}
          `
        : html`
            <p class="hint">
              No switch can be bound. A switch needs to support Matter bindings
              and to send On/Off commands.
            </p>
          `}
      ${this._renderError()}
      <div class="dialog-actions">
        <button
          type="button"
          class="btn btn-secondary"
          @click=${this._handleClose}
        >
          Cancel
        </button>
        <button
          type="button"
          class="btn btn-primary"
          ?disabled=${!isReady}
          @click=${() => source && plan && this._handleConfirm(source, plan)}
        >
          ${source && plan ? this._confirmLabel(source, plan) : "Bind"}
        </button>
      </div>
    `;
  }

  private _confirmLabel(source: SwitchOption, plan: RoomBindingPlan) {
    const all = plural(lightsToBind(plan, source).length);
    if (!plan.isBound) return `Bind ${all}`;
    if (plan.joining.length > 0) return `Add ${plural(plan.joining.length)}`;
    return plan.replace.length > 0 ? "Update the switch" : `Check ${all}`;
  }

  private _renderNoRoom(source: SwitchOption) {
    const deviceId = source.node.ha_device_id;
    return html`
      <p class="hint">
        ${source.name} has no room in Home Assistant, so its lights aren't known.
        Set its area, then press Refresh here.
      </p>
      ${deviceId
        ? html`
            <button
              type="button"
              class="btn btn-secondary btn-small"
              @click=${() => this._fire("open-device", { deviceId })}
            >
              Open its device page
            </button>
          `
        : nothing}
    `;
  }

  private _renderLights(source: SwitchOption, plan: RoomBindingPlan) {
    const checked = new Set(plan.checked.map(endpointKey));
    return html`
      <h3>Lights in ${source.area}</h3>
      <ul>
        ${plan.lights.map((light) => {
          const key = endpointKey(light);
          const isLocked = plan.locked.has(key);
          const hint = isLocked ? "Already in the group" : light.hint;
          return html`
            <li>
              <label>
                <input
                  type="checkbox"
                  .checked=${checked.has(key)}
                  ?disabled=${isLocked}
                  @change=${(e: Event) => this._handleToggle(light, e)}
                />
                <span class="name">
                  ${light.name}
                  ${hint ? html`<div class="hint">${hint}</div>` : nothing}
                </span>
              </label>
            </li>
          `;
        })}
      </ul>
      <div class="hint">${source.name}'s own lights aren't listed.</div>
      ${this._bindings === null
        ? html`
            ${this._error
              ? nothing
              : html`<p class="hint">Reading the switch's bindings…</p>`}
          `
        : html`
            ${this._renderGroupName(plan)}
            <div class="changes">
              <h3>What will change</h3>
              <dl>${this._renderChanges(source, plan)}</dl>
            </div>
          `}
    `;
  }

  private _renderGroupName(plan: RoomBindingPlan) {
    if (plan.isBound || plan.locked.size > 0) return nothing;
    if (plan.group) {
      return html`
        <p class="hint">
          ${plan.group.members.length > 0
            ? `These lights are already the group ${plan.group.name}, so the ` +
              "switch will use that."
            : "The switch already has a binding to the empty group " +
              `${plan.group.name}, so the lights will join that.`}
        </p>
      `;
    }
    return html`
      <label class="field" for="group-name">Name for the new group</label>
      <input
        id="group-name"
        type="text"
        .value=${this._groupName}
        @input=${this._handleGroupName}
      />
    `;
  }

  private _renderChanges(source: SwitchOption, plan: RoomBindingPlan) {
    const { group, isBound, joining, replace, keep, alsoControls, shared } = plan;
    const groupName = group?.name ?? (this._groupName.trim() || "(no name)");
    const leaving = replace.filter((b) => b.target_group_id !== group?.group_id);
    const row = (term: string, content: unknown) =>
      html`<dt>${term}</dt>
        <dd>${content}</dd>`;

    return html`
      ${isBound ? nothing : row("Adds", `${source.name} → group ${groupName}`)}
      ${group && joining.length > 0
        ? row(
            "Group",
            `${joinNames(joining.map((l) => l.name))} ` +
              `${joining.length > 1 ? "join" : "joins"} ${groupName}`
          )
        : isBound
          ? row("Group", "No new lights. Keys and permissions are set again.")
          : nothing}
      ${isBound ? row("Switch", `Already bound to ${groupName}.`) : nothing}
      ${replace.length > 0
        ? row(
            "Removes",
            html`${source.name} → ${this._describe(replace)}
            ${leaving.length > 0
              ? html`
                  <div class="hint">
                    Each one goes only after
                    ${leaving.some((b) => b.target_group_id !== null)
                      ? "all its lights have"
                      : "its light has"}
                    joined.
                  </div>
                `
              : nothing}`
          )
        : isBound
          ? nothing
          : row("Removes", "Nothing")}
      ${keep.length > 0
        ? row("Keeps", `${source.name} → ${this._describe(keep)}`)
        : nothing}
      ${alsoControls.length > 0
        ? row(
            "Note",
            `${joinNames(alsoControls.map((l) => l.name))} ` +
              `${alsoControls.length > 1 ? "are" : "is"} ` +
              "in the group too, so the switch controls " +
              `${alsoControls.length > 1 ? "them" : "it"} as well.`
          )
        : nothing}
      ${shared.map(({ group: other, lights }) => {
        const [are, they, them] =
          lights.length > 1 ? ["are", "They", "them"] : ["is", "It", "it"];
        return row(
          "Warning",
          `${joinNames(lights)} ${are} in group ${other} too, which has to stay ` +
            `for its other lights. ${they} would hear the switch twice, so a toggle may ` +
            `cancel itself out. To avoid that, take ${them} out of one of the ` +
            "groups first."
        );
      })}
    `;
  }

  private _handleSwitchChange(e: Event) {
    const key = (e.target as HTMLSelectElement).value;
    this._choose(findSwitches(this.nodes).find((s) => endpointKey(s) === key));
  }

  private _handleToggle(light: RoomLight, e: Event) {
    this._choices = new Map(this._choices).set(
      endpointKey(light),
      (e.target as HTMLInputElement).checked
    );
  }

  private _handleGroupName(e: Event) {
    this._groupName = (e.target as HTMLInputElement).value;
  }

  // --- running ----------------------------------------------------------------

  private _renderRun(run: RoomBindingRun) {
    const retry = retryOptions(run);
    return html`
      <div class="dialog-header" id="title" aria-live="polite">${run.title}</div>
      <ul>
        ${run.lights.map((light) =>
          this._renderRow(
            light.name,
            { ...light, note: lightNote(run, light) },
            retry.lights && light.status === "failed" ? light : null
          )
        )}
        ${this._renderRow(
          this._source?.name ?? "Switch",
          run.switch,
          retry.switch ? "switch" : null
        )}
      </ul>
      ${!run.busy && run.removed.length + run.kept.length > 0
        ? html`
            <div class="changes">
              <h3>Old bindings</h3>
              <dl>
                ${run.removed.length > 0
                  ? html`<dt>Removed</dt>
                      <dd>${this._describe(run.removed)}</dd>`
                  : nothing}
                ${run.kept.length > 0
                  ? html`<dt>Kept</dt>
                      <dd>
                        ${this._describe(run.kept)}
                        ${run.switch.status === "done" &&
                        run.kept.some((b) => b.target_group_id !== null)
                          ? html`
                              <div class="hint">
                                A light that is also in ${run.groupName} hears the
                                switch twice, so a toggle may cancel itself out.
                              </div>
                            `
                          : nothing}
                      </dd>`
                  : nothing}
              </dl>
            </div>
          `
        : nothing}
      ${this._renderError()}
      <div class="dialog-actions">
        ${retry.all
          ? html`
              <button
                type="button"
                class="btn btn-secondary"
                @click=${() => this._handleRetry("all")}
              >
                Try again
              </button>
            `
          : nothing}
        <button
          type="button"
          class="btn btn-primary"
          ?disabled=${run.busy}
          @click=${this._handleClose}
        >
          Done
        </button>
      </div>
    `;
  }

  private _renderRow(name: string, row: RunRow, retry: RetryTarget | null) {
    const { icon, label } = STATUS_ICONS[row.status];
    return html`
      <li>
        <span class="status ${row.status}" role="img" aria-label=${label}>
          ${row.status === "working"
            ? html`<div class="loading-spinner small"></div>`
            : icon}
        </span>
        <span class="name">
          ${name}
          ${row.note ? html`<div class="hint">${row.note}</div>` : nothing}
        </span>
        ${retry
          ? html`
              <button
                type="button"
                class="btn btn-secondary btn-small"
                aria-label="Retry ${name}"
                @click=${() => this._handleRetry(retry)}
              >
                Retry
              </button>
            `
          : nothing}
      </li>
    `;
  }

  private _handleConfirm(source: SwitchOption, plan: RoomBindingPlan) {
    const run = startRun(source, plan, this._groupName);
    void this._execute(run, run.request, null);
  }

  private _handleRetry(target: RetryTarget) {
    const run = this._run!;
    void this._execute(startRetry(run, target), retryRequest(run, target), run);
  }

  /** Send a request and follow it. `before` is what to show if it's turned down. */
  private async _execute(
    run: RoomBindingRun,
    request: RoomBindingRun["request"],
    before: RoomBindingRun | null
  ) {
    this._run = run;
    this._error = "";
    let unsubscribe: (() => void) | null = null;
    try {
      unsubscribe = await this.hass.connection.subscribeEvents((event) => {
        this._run = applyProgress(
          this._run ?? run,
          (event as { data: GroupProgressEvent }).data
        );
      }, EVENT_GROUP_PROGRESS);
    } catch (err) {
      console.warn("Can't follow the progress of binding a room:", err);
    }
    try {
      const result = await api.bindLights(this.hass, request);
      this._run = applyResult(this._run, result);
    } catch (err) {
      const { code, message } = readError(err);
      if (NOTHING_CHANGED.includes(code as string)) {
        this._run = before;
        this._error = `Nothing was changed: ${message}`;
      } else {
        this._run = loseRun(this._run);
        this._error = message;
      }
    } finally {
      unsubscribe?.();
    }
  }

  private _handleClose() {
    if (this._run?.busy) return;
    this._fire("close", { changed: this._run !== null });
  }

  private _fire(type: string, detail: Record<string, unknown>) {
    this.dispatchEvent(
      new CustomEvent(type, { detail, bubbles: true, composed: true })
    );
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "matter-bind-room-dialog": BindRoomDialog;
  }
}
