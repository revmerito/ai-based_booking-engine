package booking

import (
	"testing"
	"time"
)

func TestStayRestrictions(t *testing.T) {
	day := func(d int) time.Time { return time.Date(2027, 11, d, 0, 0, 0, 0, time.UTC) }
	row := func(plan any, from, to, key string, value any) object {
		return object{"room_type_id": "room", "rate_plan_id": plan, "date_from": from, "date_to": to, key: value}
	}
	plan := object{"id": "bar", "min_los": 2.0}
	cases := []struct {
		name    string
		in, out int
		rows    []object
		want    bool
	}{
		{"plan default minimum", 10, 11, nil, false},
		{"plan default minimum met", 10, 12, nil, true},
		{"date overrides plan minimum", 10, 11, []object{row("bar", "2027-11-10", "2027-11-10", "min_stay", 1.0)}, true},
		{"minimum counts on arrival only", 9, 11, []object{row("bar", "2027-11-10", "2027-11-10", "min_stay", 5.0)}, true},
		{"minimum not met", 10, 12, []object{row("bar", "2027-11-10", "2027-11-10", "min_stay", 5.0)}, false},
		{"maximum exceeded", 10, 15, []object{row("bar", "2027-11-10", "2027-11-10", "max_stay", 4.0)}, false},
		{"maximum met", 10, 14, []object{row("bar", "2027-11-10", "2027-11-10", "max_stay", 4.0)}, true},
		{"closed to arrival", 10, 12, []object{row("bar", "2027-11-10", "2027-11-10", "closed_to_arrival", true)}, false},
		{"stay through an arrival closure", 9, 12, []object{row("bar", "2027-11-10", "2027-11-10", "closed_to_arrival", true)}, true},
		{"closed to departure", 10, 12, []object{row("bar", "2027-11-12", "2027-11-12", "closed_to_departure", true)}, false},
		{"stop sell mid stay", 10, 13, []object{row("bar", "2027-11-11", "2027-11-11", "stop_sell", true)}, false},
		{"stop sell on departure day", 10, 12, []object{row("bar", "2027-11-12", "2027-11-12", "stop_sell", true)}, true},
		{"whole room stop sell", 10, 12, []object{row(nil, "2027-11-01", "2027-11-30", "stop_sell", true)}, false},
		{"plan wins over room", 10, 12, []object{row("bar", "2027-11-01", "2027-11-30", "stop_sell", false), row(nil, "2027-11-01", "2027-11-30", "stop_sell", true)}, true},
		{"another plan's rule", 10, 12, []object{row("other", "2027-11-01", "2027-11-30", "stop_sell", true)}, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			snap := snapshot{in: day(tc.in), out: day(tc.out), restrictions: tc.rows}
			if got := snap.allows(object{"id": "room"}, plan); got != tc.want {
				t.Fatalf("got %v want %v", got, tc.want)
			}
		})
	}
	snap := snapshot{in: day(10), out: day(11), plans: []object{plan, {"id": "other"}}, restrictions: []object{row("bar", "2027-11-10", "2027-11-10", "stop_sell", true)}}
	if snap.stopped(object{"id": "room"}) {
		t.Fatal("room closed although one plan still sells")
	}
	snap.restrictions = []object{row(nil, "2027-11-10", "2027-11-10", "stop_sell", true)}
	if !snap.stopped(object{"id": "room"}) {
		t.Fatal("room open although every plan is stopped")
	}
}
