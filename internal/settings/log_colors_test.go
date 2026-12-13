package settings

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

var expectedLogColors = LogColors{
	Dark: map[string]string{
		"verbose": "#6A9955", "debug": "#D0AC75", "info": "#B5CEA8", "warning": "#CE9178", "error": "#D16969",
		"date": "#6A9955", "constant": "#569CD6", "string": "#CE9178", "exceptiontype": "#D16969", "exception": "#CE9178",
	},
	Light: map[string]string{
		"verbose": "#008000", "debug": "#D0AC75", "info": "#098658", "warning": "#A31515", "error": "#811F3F",
		"date": "#008000", "constant": "#0000FF", "string": "#A31515", "exceptiontype": "#811F3F", "exception": "#A31515",
	},
}

func TestLoadLogColorsCreatesDefaultsAndPreservesUserFile(t *testing.T) {
	root := t.TempDir()
	t.Setenv("APPDATA", root)
	t.Setenv("XDG_CONFIG_HOME", root)
	path := filepath.Join(root, "symmd", "log-colors.json")
	colors, err := LoadLogColors()
	if err != nil || !reflect.DeepEqual(colors, expectedLogColors) {
		t.Fatalf("initial colors = %#v, %v", colors, err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var saved LogColors
	if err := json.Unmarshal(data, &saved); err != nil || !reflect.DeepEqual(saved, expectedLogColors) {
		t.Fatalf("saved defaults = %#v, %v", saved, err)
	}
	custom := "{\"dark\":{\"error\":\"#aBc123\"}}\n"
	if err := os.WriteFile(path, []byte(custom), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Save(Defaults()); err != nil {
		t.Fatal(err)
	}
	reloaded, err := LoadLogColors()
	if err != nil || reloaded.Dark["error"] != "#aBc123" {
		t.Fatalf("reloaded colors = %#v, %v", reloaded, err)
	}
	reloaded.Dark["error"] = expectedLogColors.Dark["error"]
	if !reflect.DeepEqual(reloaded, expectedLogColors) {
		t.Fatalf("unrelated colors changed: %#v", reloaded)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != custom {
		t.Fatalf("user file = %q, %v", data, err)
	}
}

func TestLoadLogColorsReportsInvalidFileAndKeepsIt(t *testing.T) {
	for _, test := range []struct {
		name, data, diagnostic string
	}{
		{"syntax", `{"dark":{"error":"#ABCDEF"},"light":`, "parse"},
		{"invalid color", `{"dark":{"error":"red"}}`, "dark.error must be #RRGGBB"},
	} {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("APPDATA", root)
			t.Setenv("XDG_CONFIG_HOME", root)
			dir := filepath.Join(root, "symmd")
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, "log-colors.json")
			if err := os.WriteFile(path, []byte(test.data), 0o600); err != nil {
				t.Fatal(err)
			}
			colors, err := LoadLogColors()
			if err == nil || !strings.Contains(err.Error(), test.diagnostic) || !reflect.DeepEqual(colors, expectedLogColors) {
				t.Fatalf("invalid file returned %#v, %v", colors, err)
			}
			if data, err := os.ReadFile(path); err != nil || string(data) != test.data {
				t.Fatalf("user file = %q, %v", data, err)
			}
		})
	}
}
