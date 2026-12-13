package settings

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
)

type LogColors struct {
	Dark  map[string]string `json:"dark"`
	Light map[string]string `json:"light"`
}

func defaultLogColors() LogColors {
	return LogColors{
		Dark: map[string]string{
			"verbose": "#6A9955", "debug": "#D0AC75", "info": "#B5CEA8", "warning": "#CE9178", "error": "#D16969",
			"date": "#6A9955", "constant": "#569CD6", "string": "#CE9178", "exceptiontype": "#D16969", "exception": "#CE9178",
		},
		Light: map[string]string{
			"verbose": "#008000", "debug": "#D0AC75", "info": "#098658", "warning": "#A31515", "error": "#811F3F",
			"date": "#008000", "constant": "#0000FF", "string": "#A31515", "exceptiontype": "#811F3F", "exception": "#A31515",
		},
	}
}

var logColorPattern = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

// LoadLogColors returns a usable palette even if a file operation or validation fails.
func LoadLogColors() (LogColors, error) {
	colors := defaultLogColors()
	configPath, err := Path()
	if err != nil {
		return colors, err
	}
	path := filepath.Join(filepath.Dir(configPath), "log-colors.json")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		err = createLogColors(path, colors)
		if !errors.Is(err, os.ErrExist) {
			return colors, err
		}
		// Another instance created the file after the initial read.
		data, err = os.ReadFile(path)
	}
	if err != nil {
		return colors, fmt.Errorf("read log colors: %w", err)
	}
	var overrides *LogColors
	if err := json.Unmarshal(data, &overrides); err != nil {
		return colors, fmt.Errorf("parse %s: %w", path, err)
	}
	if overrides == nil {
		return colors, fmt.Errorf("parse %s: expected a JSON object", path)
	}
	var invalid []error
	for _, theme := range []struct {
		name     string
		palette  map[string]string
		override map[string]string
	}{{"dark", colors.Dark, overrides.Dark}, {"light", colors.Light, overrides.Light}} {
		for name := range theme.palette {
			if value, ok := theme.override[name]; ok {
				if logColorPattern.MatchString(value) {
					theme.palette[name] = value
				} else {
					invalid = append(invalid, fmt.Errorf("%s.%s must be #RRGGBB", theme.name, name))
				}
			}
		}
	}
	if err := errors.Join(invalid...); err != nil {
		return colors, fmt.Errorf("validate %s: %w", path, err)
	}
	return colors, nil
}

func createLogColors(path string, colors LogColors) error {
	data, err := json.MarshalIndent(colors, "", "  ")
	if err != nil {
		return fmt.Errorf("encode log colors: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create log colors directory: %w", err)
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fmt.Errorf("create log colors: %w", err)
	}
	_, writeErr := file.Write(append(data, '\n'))
	if err := errors.Join(writeErr, file.Close()); err != nil {
		return fmt.Errorf("write log colors: %w", err)
	}
	return nil
}
