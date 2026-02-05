"""
Ashland Middle School Lunch Menu for Tidbyt
Displays today's and tomorrow's lunch
"""

load("render.star", "render")
load("time.star", "time")
load("encoding/json.star", "json")

# Menu data - February 2026
# Format: "YYYY-MM-DD": "Menu Item"
MENU = {
    # Week 1: Feb 2-6
    "2026-02-02": "Chicken Fajitas with Soft Tortilla",
    "2026-02-03": "Tortellini Alfredo with Peas",
    "2026-02-04": "Sloppy Joes with Potato Wedges",
    "2026-02-05": "Pizza Party with Caesar Salad",
    "2026-02-06": "Sausage Egg Cheese Croissant",
    # Week 2: Feb 9-13
    "2026-02-09": "Warm Cheesy Bites with Dipping Sauce",
    "2026-02-10": "Big Blue Chili Potato Bar",
    "2026-02-11": "Chicken Broccoli Ziti",
    "2026-02-12": "Pizza with Caesar Salad",
    "2026-02-13": "French Toast with Sausage",
    # Feb 16-20 is vacation
}

def get_next_school_day(current):
    """Get the next weekday date"""
    next_day = current + time.parse_duration("24h")
    # Skip weekends (check up to 3 days ahead for Fri->Mon)
    day_name = next_day.format("Mon")
    if day_name == "Sat":
        next_day = next_day + time.parse_duration("48h")  # Skip to Monday
    elif day_name == "Sun":
        next_day = next_day + time.parse_duration("24h")  # Skip to Monday
    return next_day

def main():
    # Get current time in Eastern
    now = time.now().in_location("America/New_York")
    today_str = now.format("2006-01-02")

    # Get tomorrow (next school day)
    tomorrow = get_next_school_day(now)
    tomorrow_str = tomorrow.format("2006-01-02")

    # Get menu items
    today_menu = MENU.get(today_str, "No menu available")
    tomorrow_menu = MENU.get(tomorrow_str, "No menu available")

    # Day labels
    today_day = now.format("Mon")
    tomorrow_day = tomorrow.format("Mon")

    # Split menu text into two lines if needed (wrap at ~12 chars)
    def wrap_text(text, max_chars=14):
        if len(text) <= max_chars:
            return [text, ""]
        # Find a good break point
        words = text.split(" ")
        line1 = ""
        line2 = ""
        for word in words:
            if len(line1) + len(word) + 1 <= max_chars:
                line1 = (line1 + " " + word).strip()
            else:
                line2 = (line2 + " " + word).strip()
        return [line1, line2]

    today_lines = wrap_text(today_menu)
    tomorrow_lines = wrap_text(tomorrow_menu)

    return render.Root(
        child = render.Column(
            expanded = True,
            main_align = "space_evenly",
            children = [
                # Today's lunch
                render.Column(
                    children = [
                        render.Text(
                            content = "TODAY:",
                            font = "tom-thumb",
                            color = "#ffd700",
                        ),
                        render.Text(
                            content = today_lines[0],
                            font = "tom-thumb",
                            color = "#fff",
                        ),
                        render.Text(
                            content = today_lines[1],
                            font = "tom-thumb",
                            color = "#fff",
                        ),
                    ],
                ),
                # Tomorrow's lunch
                render.Column(
                    children = [
                        render.Text(
                            content = "TOMORROW:",
                            font = "tom-thumb",
                            color = "#90EE90",
                        ),
                        render.Text(
                            content = tomorrow_lines[0],
                            font = "tom-thumb",
                            color = "#fff",
                        ),
                        render.Text(
                            content = tomorrow_lines[1],
                            font = "tom-thumb",
                            color = "#fff",
                        ),
                    ],
                ),
            ],
        ),
    )
