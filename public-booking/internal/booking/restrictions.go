package booking

import "time"

// rule returns one stay rule of a rate plan on a date: the plan's own value,
// else the value set for the whole room, else nil. The dashboard applies the
// same order in backend/app/calendar/rate_calendar.py.
func (snap snapshot) rule(room, plan object, day time.Time, key string) any {
	rid, pid, d := str(room, "id", ""), str(plan, "id", ""), day.Format(time.DateOnly)
	var found any
	for _, r := range snap.restrictions {
		owner := str(r, "rate_plan_id", "")
		if r[key] == nil || str(r, "room_type_id", "") != rid || (owner != "" && owner != pid) || str(r, "date_from", "") > d || str(r, "date_to", "") < d {
			continue
		}
		if owner != "" {
			return r[key]
		}
		found = r[key]
	}
	return found
}

// allows reports whether the stay respects the plan's length-of-stay, arrival,
// departure and stop-sell rules.
func (snap snapshot) allows(room, plan object) bool {
	nights := snap.out.Sub(snap.in).Hours() / 24
	rules := object{
		"min":       snap.rule(room, plan, snap.in, "min_stay"),
		"max":       snap.rule(room, plan, snap.in, "max_stay"),
		"arrival":   snap.rule(room, plan, snap.in, "closed_to_arrival"),
		"departure": snap.rule(room, plan, snap.out, "closed_to_departure"),
	}
	if nights < num(rules, "min", num(plan, "min_los", 1)) || nights > num(rules, "max", nights) || flag(rules, "arrival", false) || flag(rules, "departure", false) {
		return false
	}
	for day := snap.in; day.Before(snap.out); day = day.AddDate(0, 0, 1) {
		if flag(object{"stop": snap.rule(room, plan, day, "stop_sell")}, "stop", false) {
			return false
		}
	}
	return true
}

// stopped reports whether no rate plan of the room is on sale on the first night.
func (snap snapshot) stopped(room object) bool {
	plans := snap.plans
	if len(plans) == 0 {
		plans = []object{{}}
	}
	for _, p := range plans {
		offered := flag(nested(nested(room, "rate_plan_overrides"), str(p, "id", "")), "is_active", true)
		if offered && !flag(object{"stop": snap.rule(room, p, snap.in, "stop_sell")}, "stop", false) {
			return false
		}
	}
	return true
}
