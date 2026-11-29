import { THREAD_REFERENCE_MIME, threadReferenceURI } from "@/utils/thread-reference"
import { SKILL_REFERENCE_MIME, pickerSkills, skillReferenceURI } from "@/utils/skill-reference"
import { rememberingHarness } from "@/components/prompt-input/harness-choice"
import { subagentCounts, threadSubagents } from "@/components/session/subagent-list"
import { PermissionModePill } from "@/components/prompt-input/permission-mode-pill"
import type { Skill } from "@tenon/schema/skill"
import { sessionTitle } from "@/utils/session-title"
import { useDialog } from "@tenon/ui/context/dialog"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@tenon/ui/v2/dialog-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { KeybindV2 } from "@tenon/ui/v2/keybind-v2"
import { MenuV2 } from "@tenon/ui/v2/menu-v2"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import type { ReferenceInfo } from "@opencode-ai/sdk/v2/client"
import { createEffect, createMemo, createResource, For, on, onCleanup, Show, type JSX } from "solid-js"
import { useQuery } from "@tanstack/solid-query"
import { pathKey } from "@/utils/path-key"
import { ModelSelectorPopoverV2 } from "@/components/dialog-select-model"
import { DialogSelectModelUnpaidV2 } from "@/components/dialog-select-model-unpaid-v2"
import { PromptModelPill } from "@/components/prompt-input/model-pill"
import { HarnessIcon } from "@/components/harness-icon"
import { PromptDictationButton } from "@/components/prompt-input/dictation-button"
import type { PromptInputProps } from "@/components/prompt-input/contracts"
import type { PromptInputHarnessController } from "@/components/prompt-input/harness-controls"
import { normalizePromptHistoryEntry, promptLength, type PromptHistoryComment } from "@/components/prompt-input/history"
import { createPersistedPromptInputHistory } from "@/components/prompt-input/history-store"
import { promptDesignPlaceholder, promptPlaceholder } from "@/components/prompt-input/placeholder"
import { createPromptSubmit, followupPreference } from "@/components/prompt-input/submit"
import { registerReplySender } from "@/components/prompt-input/reply-bridge"
import { createPersistedPromptStash, type PromptStash } from "@/components/prompt-input/stash-store"
import { selectionFromLines, type SelectedLineRange, useFile } from "@/context/file"
import { useComments } from "@/context/comments"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePermission } from "@/context/permission"
import { type ImageAttachmentPart, usePrompt } from "@/context/prompt"
import { usePlatform } from "@/context/platform"
import { useSDK } from "@/context/sdk"
import { useSettings } from "@/context/settings"
import { useSync } from "@/context/sync"
import { useServerSync } from "@/context/server-sync"
import { createSessionTabs } from "@/pages/session/helpers"
import { showToast } from "@/utils/toast"
import { PromptInputV2, type PromptInputV2Suggestion } from "@tenon/session-ui/v2/prompt-input"
import { Harness } from "@tenon/schema/harness"
import { DEFAULT_INPUTS, mediaPlan } from "@/components/prompt-input/attachment-media"
import { attachmentNote, createNoteDetails } from "@/components/prompt-input/attachment-note"
import { frameGrids, setAttachmentTranscriber } from "@/components/prompt-input/attachment-prepare"
import { modelInputs } from "@/components/prompt-input/submit"
import {
  createPromptInputV2Controller,
  createPromptInputV2State,
  type PromptInputV2Interaction,
} from "@tenon/session-ui/v2/prompt-input/interaction"

export type PromptInputV2ComposerProps = {
  class?: string
  controller: PromptInputV2ComposerController
  harness?: PromptInputHarnessController
  borderUnderlay?: boolean
  /** Extra controls before the stash menu. */
  trailing?: JSX.Element
  /** A strip attached to the composer's top edge, such as the thread's context strip. */
  header?: JSX.Element
  /** A row inside the box above the text, such as the new thread's folder and worktree. */
  boxHeader?: JSX.Element
  /** A section of the same tray above the box header, such as the thread's checklist. */
  boxHeaderTop?: JSX.Element
}

export type PromptInputV2ControllerProps = Omit<PromptInputProps, "class" | "submission">
export type PromptInputV2ComposerController = PromptInputV2Interaction & {
  readonly model: PromptInputProps["controls"]["model"]
  readonly stash: PromptStash & { save: () => void; restore: (id: string) => void }
}

export function PromptInputV2Composer(props: PromptInputV2ComposerProps) {
  const dialog = useDialog()
  const command = useCommand()
  const language = useLanguage()
  const platform = usePlatform()
  const noteDetails = createNoteDetails()
  // Audio the model can't hear is transcribed by the local dictation engine (desktop only).
  setAttachmentTranscriber(
    platform.dictation?.transcribe ? (samples) => platform.dictation!.transcribe!(samples) : undefined,
    (event) =>
      showToast({
        description: language.t(
          event.kind === "transcribing"
            ? "secondBrain.attachment.transcribing"
            : "secondBrain.attachment.transcribeFailed",
          { name: event.filename },
        ),
      }),
  )
  const settings = useSettings()
  // A pick here is the next new thread's starting harness and model (Settings › Harnesses, "last one I used").
  const harness = () => props.harness && rememberingHarness(props.harness, settings.harnesses.setLastUsed)
  // The built-in loop is known by id, so its model and variant controls don't wait on the harness list.
  const builtInLoop = () => {
    if (!props.harness) return true
    const id = props.harness.current()
    const instance = props.harness.instances()?.find((item) => item.id === id)
    return instance ? instance.driver === Harness.OpenCodeDriver : id === Harness.OpenCode
  }
  // The built-in loop picks its model from providers, in the same dialog as the model command.
  const chooseBuiltInModel = () => {
    if (!props.controller.model.paid)
      return void dialog.show(() => <DialogSelectModelUnpaidV2 model={props.controller.model.selection} />)
    void import("@/components/dialog-select-model").then(({ DialogSelectModel }) =>
      dialog.show(() => <DialogSelectModel model={props.controller.model.selection} />, props.controller.restoreFocus),
    )
  }

  return (
    // The composer is at most 560px wide, centred in its column; the thread column keeps its own width.
    <div class="mx-auto flex w-full max-w-[560px] flex-col">
      {props.header}
      <PromptInputV2
        controller={props.controller}
        headerControl={props.boxHeader}
        headerTop={props.boxHeaderTop}
        quoteRemoveLabel={language.t("secondBrain.quote.remove")}
        attachmentNote={(attachment) => {
          // How it will reach the selected model: the built-in agent's model reports its inputs; a harness's model
          // is taken to read images and PDF (#330).
          noteDetails.load(attachment)
          const inputs =
            (builtInLoop() ? modelInputs(props.controller.model.selection.current()) : undefined) ?? DEFAULT_INPUTS
          const note = attachmentNote(
            attachment.mime,
            inputs,
            noteDetails.get(attachment.id),
            !!platform.dictation?.transcribe,
          )
          return note && language.t(note.key, note.params)
        }}
        runtimeControl={
          harness() ? (
            <>
              <PromptModelPill
                harness={harness()!}
                builtIn={builtInLoop()}
                builtInModel={{
                  name: props.controller.model.selection.current()?.name ?? language.t("dialog.model.select.title"),
                  choose: chooseBuiltInModel,
                }}
                builtInVariant={{
                  options: () => ["default", ...props.controller.model.selection.variant.list()],
                  current: () => props.controller.model.selection.variant.current() ?? "default",
                  set: (value) => props.controller.model.selection.variant.set(value === "default" ? undefined : value),
                  disabled: () => props.controller.model.loading,
                }}
              />
              <PermissionModePill />
            </>
          ) : undefined
        }
        agentControlVisible={builtInLoop()}
        // With a harness, the one model pill holds the model and reasoning; the separate pickers are the fallback.
        modelControlVisible={builtInLoop() && !props.harness}
        borderUnderlay={props.borderUnderlay}
        class={props.class}
        variantControlVisible={builtInLoop() && !props.harness}
        trailingControl={
          <>
            {props.trailing}
            <Show when={platform.dictation}>
              {(dictation) => (
                <PromptDictationButton dictation={dictation()} restoreFocus={() => props.controller.restoreFocus()} />
              )}
            </Show>
            <PromptStashMenu stash={props.controller.stash} />
          </>
        }
        attachKeybind={command.keybindParts("file.attach")}
        attachShortcut={command.keybind("file.attach")}
        modelControl={
          builtInLoop() ? (
            <PromptInputV2ModelControl
              loading={props.controller.model.loading}
              paid={props.controller.model.paid}
              title={language.t("command.model.choose")}
              keybind={command.keybindParts("model.choose")}
              model={props.controller.model.selection}
              modelName={props.controller.model.selection.current()?.name ?? language.t("dialog.model.select.title")}
              onClose={props.controller.restoreFocus}
              onUnpaidClick={() =>
                dialog.show(() => <DialogSelectModelUnpaidV2 model={props.controller.model.selection} />)
              }
            />
          ) : undefined
        }
      />
    </div>
  )
}

export function usePromptInputV2Controller(props: PromptInputV2ControllerProps): PromptInputV2ComposerController {
  const sdk = useSDK()
  const sync = useSync()
  const serverSync = useServerSync()
  const files = useFile()
  const layout = useLayout()
  const comments = useComments()
  const dialog = useDialog()
  const command = useCommand()
  const permission = usePermission()
  const language = useLanguage()
  const platform = usePlatform()
  const settings = useSettings()
  const prompt = props.state ?? usePrompt()
  let editor: HTMLDivElement | undefined

  const interaction = createPromptInputV2State()
  const mode = () => interaction[0].mode
  const history = props.history ?? createPersistedPromptInputHistory()
  const tabs = () => props.controls.session.tabs
  const activeFileTab = createSessionTabs({
    tabs,
    pathFromTab: files.pathFromTab,
    normalizeTab: (tab) => (tab.startsWith("file://") ? files.tab(tab) : tab),
  }).activeFileTab
  const recent = createMemo(() => {
    const all = tabs().all()
    const active = activeFileTab()
    const order = active ? [active, ...all.filter((tab) => tab !== active)] : all
    return order.reduce<string[]>((result, tab) => {
      const path = files.pathFromTab(tab)
      if (!path || result.includes(path)) return result
      return [...result, path]
    }, [])
  })
  const info = createMemo(() => (props.controls.session.id ? sync().session.get(props.controls.session.id) : undefined))
  // Tenon's switched-on skills, then the active harness's own. Only Tenon skills carry their instructions.
  // This is the same query Settings → Skills reads, so a refresh there, a switch, or a skill added on disk is
  // seen here too instead of a list frozen when the composer mounted.
  const skillsQuery = useQuery(() => ({
    ...serverSync().queryOptions.skills(pathKey(sdk().directory)),
    placeholderData: (previous) => previous,
  }))
  // Opening the "/" menu re-reads the folders: a skill added since the last look shows up without a restart.
  const refreshSkills = () => void skillsQuery.refetch()
  const skillData = createMemo<[Skill.Catalog, Skill.Info[]] | undefined>(() => {
    const data = skillsQuery.data
    return data && [data.catalog, [...data.skills]]
  })
  // The inline "/" popover opens either by typing a slash or from the composer menu; either way the list is fresh.
  createEffect(
    on(
      () => interaction[0].popover.type,
      (type) => type === "command-inline" && refreshSkills(),
      { defer: true },
    ),
  )
  const skills = createMemo(() => {
    const catalog = skillData()?.[0]
    if (!catalog) return []
    return pickerSkills(
      catalog,
      props.newSessionHarness ?? (info() as { harnessInstanceID?: string } | undefined)?.harnessInstanceID,
    )
  })
  const working = createMemo(() => sync().data.session_working(props.controls.session.id ?? ""))
  const runningSubagents = createMemo(() => {
    const id = props.controls.session.id
    if (!id) return 0
    return subagentCounts(threadSubagents(sync().data.message[id] ?? [], (messageID) => sync().data.part[messageID]))
      .running
  })
  const attachments = createMemo(() =>
    prompt.current().filter((part): part is ImageAttachmentPart => part.type === "image"),
  )
  const commentCount = createMemo(() => {
    if (mode() === "shell") return 0
    return prompt.context.items().filter((item) => item.type === "quote" || !!item.comment?.trim()).length
  })
  const blank = createMemo(() => {
    const text = prompt
      .current()
      .map((part) => ("content" in part ? part.content : ""))
      .join("")
    return text.trim().length === 0 && attachments().length === 0 && commentCount() === 0
  })
  const stopping = createMemo(() => working() && blank())
  const placeholder = createMemo(() =>
    promptPlaceholder({
      mode: mode(),
      commentCount: commentCount(),
      example: mode() === "shell" ? "git status" : "",
      suggest: false,
      t: (key, params) => language.t(key as Parameters<typeof language.t>[0], params as never),
    }),
  )
  const designPlaceholder = () =>
    promptDesignPlaceholder(mode(), placeholder(), (key, params) =>
      language.t(key as Parameters<typeof language.t>[0], params as never),
    )

  const historyComments = () => {
    const byID = new Map(comments.all().map((item) => [`${item.file}\n${item.id}`, item] as const))
    return prompt.context.items().flatMap((item) => {
      if (item.type !== "file") return []
      const comment = item.comment?.trim()
      if (!comment) return []
      const selection = item.commentID ? byID.get(`${item.path}\n${item.commentID}`)?.selection : undefined
      const nextSelection =
        selection ??
        (item.selection
          ? ({ start: item.selection.startLine, end: item.selection.endLine } satisfies SelectedLineRange)
          : undefined)
      if (!nextSelection) return []
      return [
        {
          id: item.commentID ?? item.key,
          path: item.path,
          selection: { ...nextSelection },
          comment,
          time: item.commentID ? (byID.get(`${item.path}\n${item.commentID}`)?.time ?? Date.now()) : Date.now(),
          origin: item.commentOrigin,
          preview: item.preview,
        } satisfies PromptHistoryComment,
      ]
    })
  }
  const restoreHistoryComments = (items: PromptHistoryComment[]) => {
    comments.replace(
      items.map((item) => ({
        id: item.id,
        file: item.path,
        selection: { ...item.selection },
        comment: item.comment,
        time: item.time,
      })),
    )
    prompt.context.replaceComments(
      items.map((item) => ({
        type: "file",
        path: item.path,
        selection: selectionFromLines(item.selection),
        comment: item.comment,
        commentID: item.id,
        commentOrigin: item.origin,
        preview: item.preview,
      })),
    )
  }

  const accepting = createMemo(() => {
    const id = props.controls.session.id
    if (!id) return permission.isAutoAcceptingDirectory(sdk().directory)
    return permission.isAutoAccepting(id, sdk().directory)
  })
  const submission = createPromptSubmit({
    onNewSessionHarness: (choice) => settings.harnesses.setLastUsed(choice),
    skill: (name) => skillData()?.[1].find((skill) => skill.name === name)?.content,
    modelProfile: (modelID) => settings.modelProfiles.for(modelID),
    prompt,
    info,
    imageAttachments: attachments,
    commentCount,
    autoAccept: accepting,
    mode,
    working,
    editor: () => editor,
    queueScroll: () => requestAnimationFrame(() => editor?.scrollIntoView({ block: "nearest" })),
    promptLength,
    addToHistory: (value, mode) => controller.addHistory(value, mode),
    resetHistoryNavigation: () => controller.resetHistory(),
    setMode: (next) => controller.dispatch({ type: next === "shell" ? "mode.shell" : "mode.normal" }),
    setPopover: (popover) => {
      if (!popover) controller.dispatch({ type: "popover.close" })
    },
    newSessionWorktree: () => props.newSessionWorktree,
    newSessionHarness: () => props.newSessionHarness,
    newSessionHarnessModel: () => props.newSessionHarnessModel,
    harnessDriver: () => props.harnessDriver,
    harnessSettled: () => props.harnessSettled?.(),
    onNewSessionWorktreeReset: props.onNewSessionWorktreeReset,
    followup: () =>
      followupPreference({
        preference: settings.general.followup(),
        external: !!props.harnessDriver && props.harnessDriver !== Harness.OpenCodeDriver,
        runningSubagents: runningSubagents(),
      }),
    onAbort: props.onAbort,
    onSubmit: props.onSubmit,
    model: props.controls.model.selection,
  })

  const referenceDescription = (reference: ReferenceInfo) =>
    reference.source.type === "git" ? reference.source.repository : reference.source.path
  const references = createMemo(() =>
    sync()
      .data.reference.filter((reference) => !reference.hidden)
      .map((reference) => ({
        id: `reference:${reference.name}`,
        kind: "reference" as const,
        label: `@${reference.name}`,
        path: reference.path,
        description: reference.description ?? referenceDescription(reference),
        mention: {
          type: "file" as const,
          path: reference.path,
          content: `@${reference.name}`,
          start: 0,
          end: 0,
          mime: "application/x-directory",
          filename: reference.name,
        },
      })),
  )
  const resources = createMemo(() =>
    Object.values(sync().data.mcp_resource).map((resource) => ({
      id: `resource:${resource.server}:${resource.uri}`,
      kind: "resource" as const,
      label: `@${resource.name}`,
      path: resource.uri,
      description: resource.description,
      mention: {
        type: "file" as const,
        path: resource.uri,
        content: `@${resource.name}`,
        start: 0,
        end: 0,
        mime: resource.mimeType ?? "text/plain",
        filename: resource.name,
        url: resource.uri,
        source: {
          type: "resource" as const,
          text: { value: `@${resource.name}`, start: 0, end: resource.name.length + 1 },
          clientName: resource.server,
          uri: resource.uri,
        },
      },
      resource,
    })),
  )
  // Other threads in this folder, newest first; picking one attaches it as a reference.
  const threads = createMemo(() =>
    sync()
      .data.session.filter((session) => session.id !== props.controls.session.id && !session.parentID)
      .toSorted((a, b) => b.time.updated - a.time.updated)
      .slice(0, 30)
      .map((session) => {
        const title = sessionTitle(session.title) || session.id
        return {
          id: `thread:${session.id}`,
          kind: "thread" as const,
          label: `@${title}`,
          description: language.t("secondBrain.threadReference.description"),
          mention: {
            type: "file" as const,
            path: title,
            content: `@${title}`,
            start: 0,
            end: 0,
            mime: THREAD_REFERENCE_MIME,
            filename: title,
            url: threadReferenceURI(session.id),
          },
        }
      }),
  )
  const context = createMemo<PromptInputV2Suggestion[]>(() => [
    ...references(),
    ...threads(),
    ...props.controls.agents.available
      .filter((agent) => !agent.hidden && agent.mode !== "primary")
      .map((agent) => ({
        id: `agent:${agent.name}`,
        kind: "agent" as const,
        label: `@${agent.name}`,
        mention: { type: "agent" as const, name: agent.name, content: `@${agent.name}`, start: 0, end: 0 },
      })),
    ...resources(),
    ...recent().map((path) => ({
      id: `file:${path}`,
      kind: "file" as const,
      label: path,
      path,
      recent: true,
      mention: { type: "file" as const, path, content: `@${path}`, start: 0, end: 0 },
    })),
  ])
  const slashCommands = createMemo(() => [
    ...sync().data.command.map((item) => ({
      id: `custom.${item.name}`,
      trigger: item.name,
      title: item.name,
      description: item.description,
      type: "custom" as const,
    })),
    ...command.options
      .filter((item) => !item.disabled && !item.id.startsWith("suggested.") && item.slash)
      .map((item) => ({
        id: item.id,
        trigger: item.slash!,
        title: item.title,
        description: item.description,
        type: "builtin" as const,
      })),
  ])
  const commands = createMemo<PromptInputV2Suggestion[]>(() => [
    // A skill becomes a chip, so any number of them can join one message.
    ...skills().map((skill) => ({
      id: `skill.${skill.name}`,
      kind: "skill" as const,
      label: `/${skill.name}`,
      trigger: skill.name,
      title: skill.name,
      description: skill.description,
      mention: {
        type: "file" as const,
        path: skill.name,
        content: `/${skill.name}`,
        start: 0,
        end: 0,
        mime: SKILL_REFERENCE_MIME,
        filename: skill.name,
        url: skillReferenceURI(skill.name),
      },
    })),
    // The v1 server also lists skills as commands; the chip replaces those.
    ...slashCommands()
      .filter((item) => item.type === "builtin" || !skills().some((skill) => skill.name === item.trigger))
      .map((item) => ({
        id: item.id,
        kind: "command" as const,
        label: `/${item.trigger}`,
        trigger: item.trigger,
        title: item.title,
        description: item.description,
        keybind: command.keybindParts(item.id),
      })),
  ])
  // Agents and providers load per directory, so they read as empty while a session switch or a first
  // load is in flight. Keep the last resolved list in place (disabled) instead of unmounting the
  // control, which made the toolbar jump.
  const variants = createMemo<string[]>(
    (previous) =>
      props.controls.model.loading && previous.length > 1
        ? previous
        : ["default", ...props.controls.model.selection.variant.list()],
    ["default"],
  )
  const agents = createMemo<{ options: string[]; current: string; loading: boolean } | undefined>((previous) => {
    const state = props.controls.agents
    if (state.loading) return previous && { ...previous, loading: true }
    if (!state.visible || state.options.length === 0) return undefined
    return { options: state.options, current: state.current || (previous?.current ?? ""), loading: false }
  })
  // One stable object: the toolbar mounts it with a keyed Show, so a fresh object would remount the select.
  const agentControl = {
    options: () => (agents()?.options ?? []).map((name) => ({ id: name, label: name })),
    current: () => agents()?.current ?? "",
    disabled: () => agents()?.loading ?? false,
    onSelect: (value: string) => props.controls.agents.select(value),
    keybind: () => command.keybindParts("agent.cycle"),
  }
  const controller = createPromptInputV2Controller({
    store: () => prompt.capture().store,
    state: interaction,
    identity: () => prompt.capture(),
    history: {
      entries: (mode) =>
        history.entries(mode).map((value) => {
          const entry = normalizePromptHistoryEntry(value)
          return { prompt: entry.prompt, metadata: entry.comments }
        }),
      add: (value, mode) => history.add(value, mode, mode === "shell" ? [] : historyComments()),
      capture: historyComments,
      restore: (metadata) => restoreHistoryComments(metadata as PromptHistoryComment[]),
    },
    commands,
    context,
    searchContextFiles: async (query, signal) =>
      (await files.searchFilesAndDirectories(query, { limit: 30, signal })).map((path) => ({
        id: `file:${path}`,
        kind: "file",
        label: path,
        path,
        mention: { type: "file", path, content: `@${path}`, start: 0, end: 0 },
      })),
    onContextRemove(item) {
      if (item?.type === "file" && item.commentID) comments.remove(item.path, item.commentID)
    },
    openAttachment: (attachment) =>
      dialog.show(() =>
        // A video for a model that reads only images opens on the frame grids it will be sent as (#330).
        attachment.mime.startsWith("video/") &&
        mediaPlan(attachment.mime, modelInputs(props.controls.model.selection.current()) ?? DEFAULT_INPUTS) ===
          "frames" ? (
          <FrameGridPreview url={attachment.blob.url} name={attachment.filename} />
        ) : (
          <AttachmentPreview src={attachment.blob.url} name={attachment.filename} />
        ),
      ),
    openContext(key) {
      const item = controller.contextItem(key)
      if (item?.type === "file") openComment(item, props, sync, layout, files, comments)
    },
    onEditor(element) {
      editor = element as HTMLDivElement
      props.ref?.(editor)
    },
    onSuggestionSelect(item) {
      if (item.kind !== "command") return
      const selected = slashCommands().find((entry) => entry.id === item.id)
      if (!selected || selected.type === "custom") return
      return () => command.trigger(selected.id, "slash")
    },
    attachments: {
      picker: platform.openAttachmentPickerDialog,
      directory: () => sdk().directory,
      isDialogActive: () => !!dialog.active,
      warn: () =>
        showToast({
          title: language.t("prompt.toast.pasteUnsupported.title"),
          description: language.t("prompt.toast.pasteUnsupported.description"),
        }),
      duplicate: () => showToast({ title: language.t("prompt.toast.attachmentDuplicate.title") }),
      onError: (error) =>
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: error instanceof Error ? error.message : String(error),
        }),
      readClipboardImage: platform.readClipboardImage,
      getPathForFile: platform.getPathForFile,
      store: platform.draftStore?.putBlob,
    },
    view: {
      placeholder: designPlaceholder,
      get agent() {
        return agents() ? agentControl : undefined
      },
      variant: {
        options: () => variants().map((value) => ({ id: value, label: value })),
        current: () => props.controls.model.selection.variant.current() ?? "default",
        disabled: () => props.controls.model.loading,
        onSelect: (value) => props.controls.model.selection.variant.set(value === "default" ? undefined : value),
        keybind: () => command.keybindParts("model.variant.cycle"),
      },
      submit: {
        stopping,
        working,
        onSubmit: (options) => void submission.handleSubmit(new Event("submit"), options),
        onStop: () => void submission.abort(),
      },
      stash: () => stash.save(),
    },
  })
  // The reply card over the timeline sends a reply to a passage through this composer's send path.
  onCleanup(
    registerReplySender({
      send: (reply) => void submission.handleSubmit(new Event("submit"), { reply }),
      add: (reply) => prompt.context.add({ type: "quote", text: reply.quote, comment: reply.text.trim() || undefined }),
      submit: () => void submission.handleSubmit(new Event("submit")),
    }),
  )
  Object.defineProperty(controller, "model", { get: () => props.controls.model })
  // Stash keeps prompt text, mentions, and images; comment context stays attached to the composer.
  const stashStore = createPersistedPromptStash()
  const stash = {
    ...stashStore,
    save() {
      if (!stashStore.push(prompt.current())) return
      prompt.reset()
      controller.resetHistory()
      controller.restoreFocus(0)
      showToast({ title: language.t("secondBrain.composer.stash.saved") })
    },
    restore(id: string) {
      const entry = stashStore.take(id)
      if (!entry) return
      // Swap rather than overwrite: an unsent composer prompt goes back into the stash.
      stashStore.push(prompt.current())
      controller.dispatch({ type: "mode.normal" })
      controller.resetHistory()
      prompt.set(entry.prompt, promptLength(entry.prompt))
      controller.restoreFocus(promptLength(entry.prompt))
    },
  }
  Object.defineProperty(controller, "stash", { value: stash })

  command.register("prompt-input", () => [
    {
      id: "file.attach",
      title: language.t("prompt.action.attachFile"),
      category: language.t("command.category.file"),
      keybind: "mod+u",
      disabled: controller.state.mode !== "normal",
      onSelect: () => controller.attach(),
    },
    {
      id: "prompt.mode.shell",
      title: language.t("command.prompt.mode.shell"),
      category: language.t("command.category.session"),
      keybind: "mod+shift+x",
      disabled: controller.state.mode === "shell",
      onSelect: () => controller.dispatch({ type: "mode.shell" }),
    },
    {
      id: "prompt.mode.normal",
      title: language.t("command.prompt.mode.normal"),
      category: language.t("command.category.session"),
      keybind: "mod+shift+e",
      disabled: controller.state.mode === "normal",
      onSelect: () => controller.dispatch({ type: "mode.normal" }),
    },
  ])

  return controller as PromptInputV2ComposerController
}

function AttachmentPreview(props: { src: string; name: string }) {
  return (
    <Dialog size="x-large">
      <DialogHeader>
        <DialogTitle>
          <span class="block truncate">{props.name}</span>
        </DialogTitle>
      </DialogHeader>
      <DialogBody class="min-h-0 items-center justify-center px-4 pb-4">
        <img
          src={props.src}
          alt={props.name}
          class="max-h-[min(calc(100vh-180px),512px)] max-w-full rounded-[16px] object-contain"
        />
      </DialogBody>
    </Dialog>
  )
}

/** The frame grids a video becomes, built the same way as when it is sent. */
function FrameGridPreview(props: { url: string; name: string }) {
  const language = useLanguage()
  const [grids] = createResource(
    () => props.url,
    (url) =>
      fetch(url)
        .then((response) => response.blob())
        .then(frameGrids)
        .then((blobs) => blobs.map((blob) => URL.createObjectURL(blob)))
        .catch(() => [] as string[]),
  )
  onCleanup(() => grids.latest?.forEach((url) => URL.revokeObjectURL(url)))
  return (
    <Dialog size="x-large">
      <DialogHeader>
        <DialogTitle>
          <span class="block truncate">{props.name}</span>
        </DialogTitle>
      </DialogHeader>
      <DialogBody class="min-h-0 flex-col gap-3 overflow-y-auto px-4 pb-4">
        <p class="type-meta text-v2-text-text-muted">
          {grids.loading
            ? language.t("secondBrain.attachment.gridsLoading")
            : (grids.latest?.length ?? 0) > 0
              ? language.t("secondBrain.attachment.gridsShown")
              : language.t("secondBrain.attachment.gridsFailed")}
        </p>
        <For each={grids.latest ?? []}>
          {(src) => (
            <img
              src={src}
              alt=""
              class="max-h-[min(calc(100vh-220px),512px)] max-w-full self-center rounded-[16px] object-contain"
            />
          )}
        </For>
      </DialogBody>
    </Dialog>
  )
}

function PromptStashMenu(props: { stash: PromptInputV2ComposerController["stash"] }) {
  const language = useLanguage()
  const preview = (entry: ReturnType<PromptStash["entries"]>[number]) =>
    entry.prompt
      .map((part) => ("content" in part ? part.content : ""))
      .join("")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => !!line) ?? `[${language.t("common.attachment")}]`
  return (
    <Show when={props.stash.entries().length > 0}>
      <TooltipV2 placement="top" value={language.t("secondBrain.composer.stash.title")}>
        <MenuV2 gutter={6} modal={false} placement="top-end">
          <MenuV2.Trigger
            as={IconButtonV2}
            data-action="prompt-stash"
            type="button"
            icon={<Icon name="archive" />}
            variant="ghost-muted"
            size="large"
            aria-label={language.t("secondBrain.composer.stash.title")}
          />
          <MenuV2.Portal>
            <MenuV2.Content style={{ "min-width": "220px", "max-width": "320px" }}>
              {/* Kobalte throws for a group label outside a group, which took down the whole window. */}
              <MenuV2.Group>
                <MenuV2.GroupLabel>{language.t("secondBrain.composer.stash.title")}</MenuV2.GroupLabel>
                <For each={props.stash.entries()}>
                  {(entry) => (
                    <MenuV2.Sub gutter={0}>
                      <MenuV2.SubTrigger data-stash-id={entry.id}>
                        <span class="truncate">{preview(entry)}</span>
                      </MenuV2.SubTrigger>
                      <MenuV2.Portal>
                        <MenuV2.SubContent>
                          <MenuV2.Item onSelect={() => props.stash.restore(entry.id)}>
                            {language.t("secondBrain.composer.stash.restore")}
                          </MenuV2.Item>
                          <MenuV2.Item onSelect={() => props.stash.remove(entry.id)}>
                            {language.t("secondBrain.composer.stash.delete")}
                          </MenuV2.Item>
                        </MenuV2.SubContent>
                      </MenuV2.Portal>
                    </MenuV2.Sub>
                  )}
                </For>
              </MenuV2.Group>
            </MenuV2.Content>
          </MenuV2.Portal>
        </MenuV2>
      </TooltipV2>
    </Show>
  )
}

function PromptInputV2ModelControl(props: {
  loading: boolean
  paid: boolean
  title: string
  keybind: string[]
  model: PromptInputV2ComposerController["model"]["selection"]
  modelName: string
  onClose: () => void
  onUnpaidClick: () => void
}) {
  // While providers load (first open, or a session switch to another directory) the control stays in
  // its slot, disabled, with the last model it showed.
  const shown = createMemo<{ modelName: string }>((previous) =>
    props.loading && previous ? previous : { modelName: props.modelName },
  )
  const content = () => (
    <>
      <span class="prompt-input-control-icon flex shrink-0">
        {/* Only the built-in loop reaches this control (no harness controller), so it shows that harness's logo,
            never the model provider's. */}
        <HarnessIcon
          instance={{ id: Harness.OpenCode, name: "" }}
          class="size-4 opacity-40 group-hover:opacity-100 transition-opacity motion-reduce:transition-none"
        />
      </span>
      <span class="prompt-input-control-label truncate leading-4">{shown().modelName}</span>
      <span class="prompt-input-control-chevron -ml-0.5 -mr-1 flex shrink-0">
        <Icon name="chevron-down" />
      </span>
    </>
  )
  const buttonClass = "prompt-input-responsive-select min-w-0 max-w-[220px] justify-start ![font-weight:500] group"
  return (
    <TooltipV2
      placement="top"
      gutter={4}
      value={
        <>
          {props.title}: {shown().modelName}
          <KeybindV2 keys={props.keybind} variant="neutral" />
        </>
      }
    >
      <Show
        when={!props.loading}
        fallback={
          <ButtonV2
            data-action="prompt-model"
            variant="ghost-muted"
            size="normal"
            class={buttonClass}
            style={{ height: "28px" }}
            aria-label={props.title}
            disabled
          >
            {content()}
          </ButtonV2>
        }
      >
        <Show
          when={props.paid}
          fallback={
            <ButtonV2
              data-action="prompt-model"
              data-control-type="dialog"
              variant="ghost-muted"
              size="normal"
              class={buttonClass}
              style={{ height: "28px" }}
              aria-label={props.title}
              onClick={props.onUnpaidClick}
            >
              {content()}
            </ButtonV2>
          }
        >
          <ModelSelectorPopoverV2
            model={props.model}
            trigger={(triggerProps) => (
              <ButtonV2
                {...triggerProps}
                variant="ghost-muted"
                size="normal"
                style={{ height: "28px" }}
                class={buttonClass}
                aria-label={props.title}
                data-action="prompt-model"
                data-control-type="popover"
              >
                {content()}
              </ButtonV2>
            )}
            onClose={props.onClose}
          />
        </Show>
      </Show>
    </TooltipV2>
  )
}

function openComment(
  item: { path: string; commentID?: string; commentOrigin?: "review" | "file" },
  props: PromptInputV2ControllerProps,
  sync: ReturnType<typeof useSync>,
  layout: ReturnType<typeof useLayout>,
  files: ReturnType<typeof useFile>,
  comments: ReturnType<typeof useComments>,
) {
  if (!item.commentID) return
  const focus = { file: item.path, id: item.commentID }
  comments.setActive(focus)
  const queueFocus = (attempts = 6) => {
    requestAnimationFrame(() => {
      comments.setFocus({ ...focus })
      if (attempts <= 0) return
      requestAnimationFrame(() => {
        const current = comments.focus()
        if (current?.file === focus.file && current.id === focus.id) queueFocus(attempts - 1)
      })
    })
  }
  const diffs = props.controls.session.id ? sync().data.session_diff[props.controls.session.id] : undefined
  const review =
    item.commentOrigin === "review" || (item.commentOrigin !== "file" && diffs?.some((diff) => diff.file === item.path))
  if (!props.controls.session.reviewPanel.opened()) props.controls.session.reviewPanel.open()
  if (review) {
    layout.fileTree.setTab("changes")
    props.controls.session.tabs.setActive("review")
    queueFocus()
    return
  }
  layout.fileTree.setTab("all")
  const tab = files.tab(item.path)
  void props.controls.session.tabs.open(tab)
  props.controls.session.tabs.setActive(tab)
  void Promise.resolve(files.load(item.path)).finally(() => queueFocus())
}
