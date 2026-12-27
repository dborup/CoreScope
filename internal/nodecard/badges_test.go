package nodecard

import (
	"image"
	"strings"
	"testing"
)

func TestBadgeLayout1780(t *testing.T) {
	in := fxRepeaterFull()
	in.Name = strings.Repeat("W", 80)
	in.Badges = []string{"Links Vest- og Sydsjælland and Københavns omegn", "Main hub in Ringkøbing-Skjern", "Key relay in Ringkøbing-Skjern", "1,200 repeaters depend on it"}
	for _, photo := range []bool{false, true} {
		if photo {
			in.Photo = image.NewRGBA(image.Rect(0, 0, 480, 480))
		}
		_, runs, err := render(in, Options{})
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, r := range runs {
			if r.X < safeMargin || r.X+r.W > Width-safeMargin {
				t.Errorf("overflow: %+v", r)
			}
			switch r.Role {
			case "achievement":
				if r.Y >= 230 || len(got)%2 == 0 && r.X+r.W >= 700 {
					t.Errorf("badge outside cell: %+v", r)
				}
				got = append(got, r.Text)
			case "label", "value", "detail":
				if r.Y-r.Size < 220 || r.Y >= footerRule-5 || photo && r.X+r.W >= photoPanel.Max.X-300 {
					t.Errorf("overlap: %+v", r)
				}
			}
		}
		if strings.Join(got, "|") != strings.Join(in.Badges, "|") {
			t.Errorf("labels: %q", got)
		}
		png, err := Render(in, Options{})
		if err != nil || len(png) > MaxCardBytes {
			t.Errorf("render: %v, %d bytes", err, len(png))
		}
	}
}
