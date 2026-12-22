//go:build windows

package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	pathpkg "path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	webview "github.com/symp1ex/go-webview2"
	"github.com/symp1ex/symmd/internal/files"
	"github.com/symp1ex/symmd/internal/logger"
	"github.com/symp1ex/symmd/internal/settings"
	"github.com/symp1ex/symmd/internal/updater"
	"github.com/symp1ex/symmd/internal/webassets"
	"github.com/symp1ex/symmd/internal/window"
)

const (
	defaultWidth            = 1100
	defaultHeight           = 760
	messageYesNoCancel      = 0x00000003
	messageYesNo            = 0x00000004
	messageIconWarning      = 0x00000030
	applicationIconID       = 1
	idYes                   = 6
	idNo                    = 7
	moveFileReplaceExisting = 0x00000001
	moveFileWriteThrough    = 0x00000008
)

var (
	user32        = syscall.NewLazyDLL("user32.dll")
	messageBoxW   = user32.NewProc("MessageBoxW")
	shell32       = syscall.NewLazyDLL("shell32.dll")
	shellExecuteW = shell32.NewProc("ShellExecuteW")
	kernel32      = syscall.NewLazyDLL("kernel32.dll")
	moveFileExW   = kernel32.NewProc("MoveFileExW")
)

type clientPreferences struct {
	settings.Preferences
	CheckForUpdates bool `json:"checkForUpdates"`
}

type updateCheckStartResult struct {
	OK      bool   `json:"ok"`
	Started bool   `json:"started"`
	Message string `json:"message,omitempty"`
}

type updateService interface {
	StartCheck(context.Context) (updater.CheckResult, <-chan updater.CheckResult)
	Install() updater.InstallResult
}

type Application struct {
	frontend           webassets.Frontend
	initial            *files.MarkdownFile
	logs               files.LogStore
	version            string
	w                  webview.WebView
	hwnd               uintptr
	logger             logger.Logger
	updater            updateService
	mu                 sync.Mutex
	settingsMu         sync.Mutex
	browserFindEnabled atomic.Bool
	dirty              bool
	closing            bool
}

func New(frontend webassets.Frontend, initial *files.MarkdownFile, version string) *Application {
	return &Application{frontend: frontend, initial: initial, version: version, updater: updater.DefaultService}
}

func (a *Application) Run() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	config, settingsErr := settings.Load()
	if settingsErr != nil {
		config = settings.Defaults()
	}
	logger.Configure(config.Logs)
	a.logger = logger.Symmd
	updater.SetLogger(a.logger)
	updater.DefaultService.SetLogs(config.Logs)
	if settingsErr != nil {
		a.logger.Warnf("settings load failed; using defaults: %v", settingsErr)
	}
	logColors, err := settings.LoadLogColors()
	if err != nil {
		a.logger.Errorf("log colors load failed; using defaults for affected colors: %v", err)
	}
	a.logger.Infof("application starting: frontend_url=%s version=%s files=%d bytes=%d initial_file=%t log=%s", a.frontend.URL, a.frontend.Version, a.frontend.FileCount, a.frontend.TotalBytes, a.initial != nil, filepath.Join(logger.Directory(), "symmd.log"))
	if changed, err := registerFileAssociations(); err != nil {
		a.logger.Errorf("file association registration failed: %v", err)
	} else if changed {
		a.logger.Infof("file association registration updated")
	}
	window.EnableDPIAwareness()
	dataPath := ""
	if configPath, err := settings.Path(); err == nil {
		dataPath = filepath.Join(filepath.Dir(configPath), "cache", "webview")
		if err := os.MkdirAll(dataPath, 0o755); err != nil {
			return fmt.Errorf("create WebView2 data directory: %w", err)
		}
	}
	w := webview.NewWithOptions(webview.WebViewOptions{
		AutoFocus:     true,
		DataPath:      dataPath,
		Debug:         os.Getenv("SYMMD_DEBUG") == "1",
		WindowOptions: initialWindowOptions(config.Window),
	})
	if w == nil {
		return errors.New("create WebView2 window: Microsoft Edge WebView2 Runtime is required")
	}
	a.w, a.hwnd = w, uintptr(w.Window())
	a.logger.Debugf("WebView2 created: hwnd=%d data_dir=%s", a.hwnd, dataPath)
	if a.hwnd == 0 {
		w.Destroy()
		return errors.New("WebView2 window did not provide an HWND")
	}
	w.SetWebResourceRequestedHandler(a.frontend.HandleWebResource)
	if err := w.AddWebResourceRequestedFilter("https://"+webassets.Host+"/*", webview.WebResourceContextAll); err != nil {
		w.Destroy()
		return fmt.Errorf("register frontend resource filter: %w", err)
	}
	if err := a.bind(logColors); err != nil {
		w.Destroy()
		return err
	}
	if err := window.DisableBrowserZoom(w); err != nil {
		w.Destroy()
		return err
	}
	if err := window.DisableBrowserAcceleratorKeys(w); err != nil {
		w.Destroy()
		return err
	}
	if err := window.EnableBrowserFindAccelerators(w, a.browserFindEnabled.Load); err != nil {
		w.Destroy()
		return err
	}
	a.installRuntimeInstrumentation()
	if err := window.ConfigureNavigationCompleted(w, func() {
		a.logger.Debugf("navigation completed")
		w.Eval(`if (typeof window.ReportRuntimeEvent === "function") { window.ReportRuntimeEvent("navigation-completed", window.location.href) }`)
	}); err != nil {
		w.Destroy()
		return fmt.Errorf("configure navigation observer: %w", err)
	}
	if err := window.ApplyChrome(w, 720, 500, a.RequestClose); err != nil {
		w.Destroy()
		return fmt.Errorf("apply window chrome: %w", err)
	}
	if err := window.ApplyIcon(w, applicationIconID); err != nil {
		w.Destroy()
		return fmt.Errorf("apply window icon: %w", err)
	}
	a.logger.Debugf("navigation starting: url=%s", a.frontend.URL)
	w.Navigate(a.frontend.URL)
	w.Run()
	if err := a.logs.CloseAll(); err != nil {
		a.logger.Warnf("close log files: %v", err)
	}
	a.logger.Infof("message loop stopped")
	a.mu.Lock()
	a.closing = true
	a.mu.Unlock()
	a.persistWindowState()
	w.Destroy()
	return nil
}

func (a *Application) bind(logColors settings.LogColors) error {
	bindings := []struct {
		name string
		fn   any
	}{
		{"ReportRuntimeEvent", a.reportRuntimeEvent},
		{"GetVersion", func() string { return a.version }},
		{"GetInitialFile", func() *files.MarkdownFile { return a.initial }},
		{"OpenFile", a.openFile},
		{"ReadFile", a.readFile},
		{"OpenLog", a.logs.Open},
		{"ReopenLogEncoding", a.logs.ReopenEncoding},
		{"ReadLog", a.logs.Read},
		{"ReadLogBefore", a.logs.ReadBefore},
		{"ReadLogWindow", a.logs.ReadWindow},
		{"StatLog", a.logs.Stat},
		{"ReplaceLog", a.logs.Replace},
		{"UndoLog", a.logs.Undo},
		{"RedoLog", a.logs.Redo},
		{"StartLogSave", a.logs.StartSave},
		{"StartLogSaveAs", a.startLogSaveAs},
		{"PollLogSave", a.logs.PollSave},
		{"CancelLogSave", a.logs.CancelSave},
		{"FindLog", a.logs.StartFind},
		{"PollLogSearch", a.logs.PollFind},
		{"CancelLogSearch", a.logs.CancelFind},
		{"CountLogMatches", a.logs.StartCount},
		{"PollLogCount", a.logs.PollCount},
		{"CancelLogCount", a.logs.CancelCount},
		{"CloseLog", a.logs.Close},
		{"SaveFile", files.Write},
		{"SaveFileAs", a.saveFileAs},
		{"CheckFile", files.State},
		{"ResolveResource", files.ResourceDataURL},
		{"OpenLink", a.openLink},
		{"SaveLinkAs", a.saveLinkAs},
		{"ShowContextMenu", func(options window.ContextMenuOptions) (string, error) {
			return window.ShowContextMenu(a.hwnd, options)
		}},
		{"ConfirmDiscard", a.confirmDiscard},
		{"ConfirmReload", a.confirmReload},
		{"GetPreferences", a.getPreferences},
		{"GetLogColors", func() settings.LogColors { return logColors }},
		{"SavePreferences", a.savePreferences},
		{"CheckApplicationUpdate", a.checkApplicationUpdate},
		{"InstallApplicationUpdate", a.installApplicationUpdate},
		{"SetDirty", a.setDirty},
		{"SetBrowserFindEnabled", a.browserFindEnabled.Store},
		{"WindowMinimize", func() { window.Minimize(a.w) }},
		{"WindowToggleMaximize", func() bool { return window.ToggleMaximized(a.w) }},
		{"WindowClose", a.RequestClose},
		{"WindowDrag", func() { window.Drag(a.w) }},
		{"WindowResize", func(hit float64) { window.Resize(a.w, uintptr(hit)) }},
		{"CloseAfterSave", a.closeAfterSave},
	}
	for _, binding := range bindings {
		if err := a.w.Bind(binding.name, binding.fn); err != nil {
			return fmt.Errorf("bind %s: %w", binding.name, err)
		}
	}
	a.logger.Debugf("JavaScript bridge registered: methods=%d", len(bindings))
	return nil
}

func initialWindowOptions(state settings.WindowState) webview.WindowOptions {
	width, height := state.Width, state.Height
	if width < 640 {
		width = defaultWidth
	}
	if height < 480 {
		height = defaultHeight
	}
	options := webview.WindowOptions{Title: "Symmd", Width: uint(width), Height: uint(height), Center: true, IconId: applicationIconID}
	if state.Width < 640 || state.Height < 480 || !window.IsRectVisible(state.X, state.Y, width, height) {
		return options
	}
	x, y := int(state.X), int(state.Y)
	options.X, options.Y, options.Center = &x, &y, false
	return options
}

const runtimeInstrumentation = `(function () {
  if (window.__symmdRuntimeInstalled) return;
  window.__symmdRuntimeInstalled = true;
  window.__symmdDropQueue = window.__symmdDropQueue || [];
  window.__symmdDropHandlerReady = false;

  var report = function (kind, detail) {
    if (typeof window.ReportRuntimeEvent === "function") {
      window.ReportRuntimeEvent(String(kind), String(detail || "")).catch(function () {});
    }
  };
  var publishDrop = function (item) {
    if (window.__symmdDropHandlerReady) {
      window.dispatchEvent(new CustomEvent("symmd-drop", { detail: item }));
    } else {
      window.__symmdDropQueue.push(item);
    }
  };
  var blockDrag = function (event) {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  };

  window.addEventListener("dragenter", blockDrag, true);
  window.addEventListener("dragover", blockDrag, true);
  window.addEventListener("drop", function (event) {
    blockDrag(event);
    var dropped = event.dataTransfer ? Array.from(event.dataTransfer.files || []) : [];
    if (dropped.length === 0) {
      publishDrop({ kind: "error", message: "The dropped item is not a file." });
      return;
    }
    var logRequested = false;
    dropped.forEach(function (file) {
      if (!/\.(md|markdown|log)$/i.test(file.name)) {
        publishDrop({ kind: "error", message: "Unsupported file: " + file.name + ". Only Markdown and log files can be opened." });
        report("drop-rejected", file.name);
        return;
      }
      if (/\.log$/i.test(file.name)) {
        if (!logRequested) publishDrop({ kind: "log" });
        logRequested = true;
        return;
      }
      file.text().then(function (content) {
        publishDrop({ kind: "file", file: { path: "", name: file.name, content: content, modifiedNs: 0 } });
        report("drop-imported", file.name);
      }).catch(function (error) {
        publishDrop({ kind: "error", message: "Could not read " + file.name + ": " + String(error) });
        report("drop-error", file.name + ": " + String(error));
      });
    });
  }, true);

  window.addEventListener("error", function (event) {
    var target = event.target;
    if (target instanceof HTMLImageElement && target.closest(".markdown-preview")) {
      report("resource-error", "Could not load preview image: browser image loading failed");
      return;
    }
    if (target && target !== window && (target.src || target.href)) {
      report("resource-error", target.src || target.href);
      return;
    }
    report("frontend-error", event.message + " @ " + event.filename + ":" + event.lineno + ":" + event.colno);
  }, true);
  window.addEventListener("unhandledrejection", function (event) {
    report("unhandled-rejection", event.reason && event.reason.stack ? event.reason.stack : String(event.reason));
  });
  document.addEventListener("DOMContentLoaded", function () { report("dom-content-loaded", window.location.href); }, { once: true });
  window.addEventListener("load", function () { report("window-loaded", window.location.href); }, { once: true });
})()`

func (a *Application) installRuntimeInstrumentation() {
	a.w.Init(runtimeInstrumentation)
	// NewWithOptions displays its initial about:blank document immediately.
	// Install the drag guard there too, covering the short interval before the
	// trusted frontend navigation creates its own instrumented document.
	a.w.Eval(runtimeInstrumentation)
}

func (a *Application) reportRuntimeEvent(kind, detail string) {
	if len(kind) > 80 {
		kind = kind[:80]
	}
	detail = strings.ReplaceAll(strings.ReplaceAll(detail, "\r", " "), "\n", " ")
	runes := []rune(detail)
	if len(runes) > 2048 {
		detail = string(runes[:2048]) + "..."
	}
	switch kind {
	case "bootstrap-error", "bridge-missing", "drop-error", "frontend-error", "resource-error", "unhandled-rejection", "context-menu-error", "monaco-worker-error":
		a.logger.Errorf("frontend event: %s: %s", kind, detail)
	case "markdown-yaml-error", "markdown-math-error", "markdown-link-error":
		a.logger.Warnf("frontend event: %s: %s", kind, detail)
	case "drop-rejected":
		a.logger.Warnf("frontend event: %s: %s", kind, detail)
	default:
		a.logger.Debugf("frontend event: %s: %s", kind, detail)
	}
}

func (a *Application) openFile() (*files.MarkdownFile, error) {
	a.logger.Debugf("SelectMarkdownFile call: owner=%d", a.hwnd)
	path, cancelled, err := window.SelectMarkdownFile(a.hwnd, a.logger.Debugf)
	if err != nil {
		a.logger.Errorf("SelectMarkdownFile return: cancelled=%t selected=%t error=%v", cancelled, path != "", err)
	} else {
		a.logger.Debugf("SelectMarkdownFile return: cancelled=%t selected=%t error=%v", cancelled, path != "", err)
	}
	if err != nil || cancelled {
		return nil, err
	}
	if !files.IsSupportedDocument(path) {
		return nil, fmt.Errorf("unsupported document: %q", path)
	}
	file, err := a.readFile(path)
	if err != nil {
		return nil, err
	}
	return &file, nil
}

func (a *Application) readFile(path string) (files.MarkdownFile, error) {
	if strings.EqualFold(filepath.Ext(path), ".log") {
		return files.DescribeLog(path)
	}
	return files.Read(path)
}

func (a *Application) saveFileAs(content string) (*files.MarkdownFile, error) {
	a.logger.Debugf("SaveMarkdownFile call: owner=%d", a.hwnd)
	path, cancelled, err := window.SaveMarkdownFile(a.hwnd, "document.md", a.logger.Debugf)
	if err != nil {
		a.logger.Errorf("SaveMarkdownFile return: cancelled=%t selected=%t error=%v", cancelled, path != "", err)
	} else {
		a.logger.Debugf("SaveMarkdownFile return: cancelled=%t selected=%t error=%v", cancelled, path != "", err)
	}
	if err != nil || cancelled {
		return nil, err
	}
	file, err := files.Write(path, content)
	if err != nil {
		return nil, err
	}
	return &file, nil
}

func (a *Application) startLogSaveAs(handle uint64) (*uint64, error) {
	info, err := a.logs.Stat(handle)
	if err != nil { return nil, err }
	path, cancelled, err := window.SaveLogFile(a.hwnd, info.Path, a.logger.Debugf)
	if err != nil || cancelled { return nil, err }
	id, err := a.logs.StartSave(handle, path)
	if err != nil { return nil, err }
	return &id, nil
}

func (a *Application) setDirty(dirty bool) { a.mu.Lock(); a.dirty = dirty; a.mu.Unlock() }

func (a *Application) RequestClose() {
	a.mu.Lock()
	if a.closing {
		a.mu.Unlock()
		return
	}
	dirty := a.dirty
	a.mu.Unlock()
	if dirty {
		choice := a.message("Save changes before closing Symmd?", "Unsaved changes", messageYesNoCancel|messageIconWarning)
		switch choice {
		case idYes:
			a.w.Eval("window.dispatchEvent(new Event('symmd-save-and-close'))")
			return
		case idNo:
		default:
			return
		}
	}
	a.closeAfterSave()
}

func (a *Application) closeAfterSave() {
	a.mu.Lock()
	if a.closing {
		a.mu.Unlock()
		return
	}
	a.closing, a.dirty = true, false
	a.mu.Unlock()
	a.persistWindowState()
	a.w.Dispatch(func() { a.w.Terminate() })
}

func (a *Application) confirmDiscard(name string) bool {
	return a.message("Discard unsaved changes in "+name+"?", "Unsaved changes", messageYesNo|messageIconWarning) == idYes
}

func (a *Application) confirmReload(name string) bool {
	return a.message(name+" was changed by another application. Reload it from disk?", "File changed", messageYesNo|messageIconWarning) == idYes
}

func (a *Application) getPreferences() clientPreferences {
	a.settingsMu.Lock()
	defer a.settingsMu.Unlock()
	config, err := settings.Load()
	if err != nil {
		config = settings.Defaults()
	}
	return clientPreferences{Preferences: config.Preferences, CheckForUpdates: config.Updater.Enabled}
}

func (a *Application) savePreferences(preferences clientPreferences) error {
	a.settingsMu.Lock()
	defer a.settingsMu.Unlock()
	config, err := settings.Load()
	if err != nil {
		return err
	}
	config.Preferences = settings.NormalizePreferences(preferences.Preferences)
	config.Updater.Enabled = preferences.CheckForUpdates
	return settings.Save(config)
}

func (a *Application) checkApplicationUpdate(automatic bool) updateCheckStartResult {
	enabled, err := a.updaterEnabled()
	if err != nil {
		return updateCheckStartResult{Message: err.Error()}
	}
	if !enabled {
		a.logger.Warnf("[Updater] Update check request ignored because updater is disabled")
		return updateCheckStartResult{Message: "updater is disabled"}
	}

	var initial updater.CheckResult
	var results <-chan updater.CheckResult
	start := func() error {
		initial, results = a.updater.StartCheck(context.Background())
		if !initial.OK {
			return errors.New(initial.Message)
		}
		return nil
	}
	if automatic {
		started, gateErr := updater.TryAutoCheck(time.Now(), start)
		if gateErr != nil {
			return updateCheckStartResult{Message: gateErr.Error()}
		}
		if !started {
			return updateCheckStartResult{OK: true}
		}
	} else if err := start(); err != nil {
		return updateCheckStartResult{Message: err.Error()}
	}

	go func() {
		if result, ok := <-results; ok {
			a.dispatchApplicationUpdateCheckResult(result)
		}
	}()
	return updateCheckStartResult{OK: true, Started: true, Message: initial.Message}
}

func (a *Application) installApplicationUpdate() updater.InstallResult {
	enabled, err := a.updaterEnabled()
	if err != nil {
		return updater.InstallResult{Message: err.Error()}
	}
	if !enabled {
		a.logger.Warnf("[Updater] Update installation request ignored because updater is disabled")
		return updater.InstallResult{Message: "updater is disabled"}
	}
	return a.updater.Install()
}

func (a *Application) updaterEnabled() (bool, error) {
	a.settingsMu.Lock()
	defer a.settingsMu.Unlock()
	config, err := settings.Load()
	if err != nil {
		return false, err
	}
	return config.Updater.Enabled, nil
}

func (a *Application) dispatchApplicationUpdateCheckResult(result updater.CheckResult) {
	a.mu.Lock()
	w := a.w
	closing := a.closing
	a.mu.Unlock()
	if closing || w == nil {
		a.logger.Debugf("[Updater] Update check result skipped because the application window is closed")
		return
	}
	payload, err := json.Marshal(result)
	if err != nil {
		a.logger.Warnf("[Updater] Failed to marshal update check result: %v", err)
		return
	}
	a.logger.Debugf("[Updater] Dispatching update check result")
	w.Dispatch(func() {
		w.Eval(fmt.Sprintf(`window.dispatchEvent(new CustomEvent("application-update-check-result", { detail: %s }));`, payload))
	})
}

func (a *Application) message(text, title string, flags uintptr) uintptr {
	message, _ := syscall.UTF16PtrFromString(text)
	caption, _ := syscall.UTF16PtrFromString(title)
	result, _, _ := messageBoxW.Call(a.hwnd, uintptr(unsafe.Pointer(message)), uintptr(unsafe.Pointer(caption)), flags)
	return result
}

func (a *Application) openLink(documentPath, reference string) (*files.MarkdownFile, error) {
	parsed, target, err := resolveLinkTarget(documentPath, reference)
	if err != nil {
		return nil, err
	}
	if target == "" {
		return nil, nil
	}
	if parsed.Scheme != "" {
		return nil, a.openShell(target)
	}
	if !files.IsSupportedDocument(target) {
		info, err := os.Stat(target)
		if err != nil {
			return nil, fmt.Errorf("open relative link: %w", err)
		}
		if info.IsDir() {
			return nil, errors.New("relative link points to a directory")
		}
		return nil, a.openShell(target)
	}
	file, err := a.readFile(target)
	if err != nil {
		return nil, err
	}
	return &file, nil
}

func resolveLinkTarget(documentPath, reference string) (*url.URL, string, error) {
	parsed, err := url.Parse(reference)
	if err != nil {
		return nil, "", fmt.Errorf("parse link: %w", err)
	}
	if parsed.Fragment != "" && parsed.Path == "" {
		return parsed, "", nil
	}
	if parsed.Scheme != "" {
		scheme := strings.ToLower(parsed.Scheme)
		if scheme != "https" && scheme != "http" && scheme != "mailto" {
			return nil, "", errors.New("link scheme is blocked")
		}
		return parsed, reference, nil
	}
	if documentPath == "" {
		return nil, "", errors.New("save the document before opening relative links")
	}
	if strings.HasPrefix(parsed.Path, "/") || strings.HasPrefix(parsed.Path, "\\") {
		return nil, "", errors.New("absolute local links are blocked")
	}
	decoded, err := url.PathUnescape(parsed.Path)
	if err != nil {
		return nil, "", fmt.Errorf("decode link path: %w", err)
	}
	target := filepath.Join(filepath.Dir(documentPath), filepath.FromSlash(decoded))
	return parsed, target, nil
}

func (a *Application) saveLinkAs(documentPath, reference string) error {
	parsed, target, err := resolveLinkTarget(documentPath, reference)
	if err != nil {
		return err
	}
	if target == "" || strings.EqualFold(parsed.Scheme, "mailto") {
		return errors.New("this link cannot be saved")
	}
	if parsed.Scheme == "" {
		info, err := os.Stat(target)
		if err != nil {
			return fmt.Errorf("save relative link: %w", err)
		}
		if info.IsDir() {
			return errors.New("relative link points to a directory")
		}
	}
	destination, cancelled, err := window.SaveLinkFile(a.hwnd, linkFileName(parsed, target), a.logger.Debugf)
	if err != nil || cancelled {
		return err
	}
	return saveLinkTarget(parsed, target, destination)
}

func linkFileName(parsed *url.URL, target string) string {
	name := filepath.Base(target)
	if parsed.Scheme != "" {
		name = pathpkg.Base(parsed.Path)
	}
	if name == "." || name == "/" || name == `\` {
		return "download"
	}
	name = strings.Map(func(character rune) rune {
		if strings.ContainsRune(`<>:"/\|?*`, character) || character < 32 {
			return '_'
		}
		return character
	}, name)
	name = strings.TrimRight(name, ". ")
	if name == "" || name == "." {
		return "download"
	}
	return name
}

func saveLinkTarget(parsed *url.URL, target, destination string) error {
	temporary, err := os.CreateTemp(filepath.Dir(destination), ".symmd-link-*")
	if err != nil {
		return fmt.Errorf("create temporary link file: %w", err)
	}
	temporaryPath := temporary.Name()
	if err := temporary.Close(); err != nil {
		os.Remove(temporaryPath)
		return fmt.Errorf("close temporary link file: %w", err)
	}
	defer os.Remove(temporaryPath)

	if parsed.Scheme != "" {
		response, err := http.DefaultClient.Get(target)
		if err != nil {
			return fmt.Errorf("download link: %w", err)
		}
		if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
			response.Body.Close()
			return fmt.Errorf("download link: HTTP status %s", response.Status)
		}
		output, err := os.OpenFile(temporaryPath, os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			response.Body.Close()
			return fmt.Errorf("open temporary link file: %w", err)
		}
		_, copyErr := io.Copy(output, response.Body)
		closeOutputErr := output.Close()
		closeResponseErr := response.Body.Close()
		if copyErr != nil {
			return fmt.Errorf("download link: %w", copyErr)
		}
		if closeOutputErr != nil {
			return fmt.Errorf("close downloaded link: %w", closeOutputErr)
		}
		if closeResponseErr != nil {
			return fmt.Errorf("close link response: %w", closeResponseErr)
		}
	} else {
		source, err := os.Open(target)
		if err != nil {
			return fmt.Errorf("open linked file: %w", err)
		}
		output, err := os.OpenFile(temporaryPath, os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			source.Close()
			return fmt.Errorf("open temporary link file: %w", err)
		}
		_, copyErr := io.Copy(output, source)
		closeOutputErr := output.Close()
		closeSourceErr := source.Close()
		if copyErr != nil {
			return fmt.Errorf("copy linked file: %w", copyErr)
		}
		if closeOutputErr != nil {
			return fmt.Errorf("close saved link: %w", closeOutputErr)
		}
		if closeSourceErr != nil {
			return fmt.Errorf("close linked file: %w", closeSourceErr)
		}
	}

	encodedTemporary, _ := syscall.UTF16PtrFromString(temporaryPath)
	encodedDestination, _ := syscall.UTF16PtrFromString(destination)
	result, _, callErr := moveFileExW.Call(uintptr(unsafe.Pointer(encodedTemporary)), uintptr(unsafe.Pointer(encodedDestination)), moveFileReplaceExisting|moveFileWriteThrough)
	if result == 0 {
		return fmt.Errorf("replace saved link: %w", callErr)
	}
	return nil
}

func (a *Application) openShell(target string) error {
	verb, _ := syscall.UTF16PtrFromString("open")
	encoded, err := syscall.UTF16PtrFromString(target)
	if err != nil {
		return fmt.Errorf("encode link: %w", err)
	}
	result, _, _ := shellExecuteW.Call(a.hwnd, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(encoded)), 0, 0, 1)
	if result <= 32 {
		return fmt.Errorf("open link: Windows error %d", result)
	}
	return nil
}

func (a *Application) persistWindowState() {
	a.settingsMu.Lock()
	defer a.settingsMu.Unlock()
	if a.hwnd == 0 {
		return
	}
	x, y, width, height, ok := window.WindowRestoreBounds(a.hwnd)
	if !ok {
		return
	}
	if width < 640 || height < 480 {
		return
	}
	config, err := settings.Load()
	if err != nil {
		config = settings.Defaults()
	}
	config.Window = settings.WindowState{X: x, Y: y, Width: width, Height: height}
	_ = settings.Save(config)
}

func LoadInitial(arguments []string) (*files.MarkdownFile, error) {
	if len(arguments) == 0 {
		return nil, nil
	}
	if len(arguments) == 1 && arguments[0] == "start" {
		return nil, nil
	}
	path := arguments[0]
	if strings.HasPrefix(path, "-") {
		return nil, fmt.Errorf("unknown option %q", path)
	}
	if !files.IsSupportedDocument(path) {
		return nil, fmt.Errorf("unsupported document: %q", path)
	}
	var file files.MarkdownFile
	var err error
	if strings.EqualFold(filepath.Ext(path), ".log") {
		file, err = files.DescribeLog(path)
	} else {
		file, err = files.Read(path)
	}
	if err != nil {
		return nil, err
	}
	return &file, nil
}

func ShowError(err error) {
	if err == nil {
		return
	}
	message, _ := syscall.UTF16PtrFromString(err.Error())
	title, _ := syscall.UTF16PtrFromString("Symmd — Error")
	messageBoxW.Call(0, uintptr(unsafe.Pointer(message)), uintptr(unsafe.Pointer(title)), 0x10)
}
