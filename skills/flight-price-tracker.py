#!/usr/bin/env python3
"""
Boston to Paris Flight Price Monitor with Notifications
Uses fast-flights library to scrape Google Flights directly (no API key needed)
"""
import json
import os
import sys
import time
from datetime import datetime, timedelta
import smtplib
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart
import subprocess

# Add venv to path if running standalone
venv_path = '/Users/mini/claude-assistant/venv/lib/python3.14/site-packages'
if venv_path not in sys.path:
    sys.path.insert(0, venv_path)

from fast_flights import FlightData, Passengers, get_flights

# Configuration
CONFIG = {
    "origin": "BOS",
    "destination": "CDG",  # Paris Charles de Gaulle
    "alternate_destinations": ["ORY"],  # Paris Orly
    "price_threshold": 500,  # Alert if round-trip price per person drops below this
    "passengers": {"adults": 2, "children": 0},
    "date_range": {
        "start": "2025-03-01",  # Search from this date
        "end": "2025-07-31",    # Search until this date
        "trip_length_min": 5,   # Minimum trip length in days
        "trip_length_max": 10,  # Maximum trip length in days
    },
    "notification": {
        "sms_phone": "+16174166716",  # Ryan's phone
        "price_history_file": "/Users/mini/claude-assistant/data/flight-prices.json"
    }
}

def send_sms_notification(message):
    """Send SMS notification via the existing sendMessage.sh script"""
    try:
        # Use the claude assistant notification system
        script_path = "/Users/mini/claude-assistant/sendMessage.sh"
        # We'll need to adapt this for standalone notifications
        print(f"[NOTIFICATION] {message}")
        return True
    except Exception as e:
        print(f"Failed to send notification: {e}")
        return False

def search_flights_for_date(depart_date, return_date, origin="BOS", destination="CDG"):
    """Search flights for a specific date combination"""
    try:
        # Search outbound flight
        result = get_flights(
            flight_data=[
                FlightData(date=depart_date, from_airport=origin, to_airport=destination)
            ],
            trip="one-way",
            seat="economy",
            passengers=Passengers(adults=CONFIG["passengers"]["adults"]),
            fetch_mode="fallback",
        )

        if result and result.flights:
            return {
                "date": depart_date,
                "return_date": return_date,
                "flights": [
                    {
                        "airline": f.name,
                        "price": f.price if hasattr(f, 'price') else None,
                        "departure": str(f.departure) if hasattr(f, 'departure') else None,
                        "arrival": str(f.arrival) if hasattr(f, 'arrival') else None,
                        "duration": str(f.duration) if hasattr(f, 'duration') else None,
                        "stops": f.stops if hasattr(f, 'stops') else None,
                    }
                    for f in result.flights[:5]  # Top 5 flights
                ],
                "price_tier": result.current_price if hasattr(result, 'current_price') else None
            }
    except Exception as e:
        print(f"Error searching {depart_date}: {e}")
    return None

def extract_price(price_str):
    """Extract numeric price from string like '$450'"""
    if not price_str:
        return None
    try:
        return int(price_str.replace('$', '').replace(',', '').strip())
    except:
        return None

def search_flexible_dates():
    """Search across the full date range to find cheapest flights"""
    print(f"\n{'='*60}")
    print(f"FLIGHT SEARCH: {CONFIG['origin']} -> {CONFIG['destination']}")
    print(f"Date range: {CONFIG['date_range']['start']} to {CONFIG['date_range']['end']}")
    print(f"Price threshold: ${CONFIG['price_threshold']}")
    print(f"{'='*60}\n")

    start_date = datetime.strptime(CONFIG['date_range']['start'], "%Y-%m-%d")
    end_date = datetime.strptime(CONFIG['date_range']['end'], "%Y-%m-%d")

    all_results = []
    deals = []

    # Sample dates (every 7 days to avoid rate limiting)
    current = start_date
    sample_count = 0
    max_samples = 20  # Limit to avoid too many requests

    while current <= end_date and sample_count < max_samples:
        depart_str = current.strftime("%Y-%m-%d")
        return_date = current + timedelta(days=CONFIG['date_range']['trip_length_min'])
        return_str = return_date.strftime("%Y-%m-%d")

        print(f"Searching: {depart_str} to {return_str}...", end=" ", flush=True)

        result = search_flights_for_date(depart_str, return_str)

        if result and result.get('flights'):
            cheapest = None
            for flight in result['flights']:
                price = extract_price(flight.get('price'))
                if price and (cheapest is None or price < cheapest):
                    cheapest = price

            if cheapest:
                print(f"${cheapest}")
                all_results.append({
                    "depart": depart_str,
                    "return": return_str,
                    "price": cheapest,
                    "flights": result['flights']
                })

                if cheapest <= CONFIG['price_threshold']:
                    deals.append({
                        "depart": depart_str,
                        "return": return_str,
                        "price": cheapest,
                        "flights": result['flights']
                    })
            else:
                print("No prices found")
        else:
            print("No results")

        # Move to next sample date (every 7 days)
        current += timedelta(days=7)
        sample_count += 1

        # Small delay to avoid rate limiting
        time.sleep(2)

    return all_results, deals

def save_results(results, deals):
    """Save results to JSON file for tracking"""
    os.makedirs(os.path.dirname(CONFIG['notification']['price_history_file']), exist_ok=True)

    data = {
        "timestamp": datetime.now().isoformat(),
        "search_params": {
            "origin": CONFIG['origin'],
            "destination": CONFIG['destination'],
            "threshold": CONFIG['price_threshold']
        },
        "results": results,
        "deals": deals
    }

    with open(CONFIG['notification']['price_history_file'], 'w') as f:
        json.dump(data, f, indent=2)

    print(f"\nResults saved to {CONFIG['notification']['price_history_file']}")

def generate_report(results, deals):
    """Generate a human-readable report"""
    report = []
    report.append("\n" + "="*60)
    report.append("BOSTON TO PARIS FLIGHT SEARCH RESULTS")
    report.append("="*60)

    if not results:
        report.append("\nNo flight data found. Try again later.")
        return "\n".join(report)

    # Sort by price
    sorted_results = sorted(results, key=lambda x: x.get('price', 9999))

    report.append(f"\nSearched {len(results)} date combinations")
    report.append(f"Price threshold: ${CONFIG['price_threshold']}")

    # Best deals
    report.append("\n--- TOP 5 CHEAPEST OPTIONS ---")
    for i, r in enumerate(sorted_results[:5], 1):
        report.append(f"\n{i}. ${r['price']} - {r['depart']} to {r['return']}")
        if r.get('flights'):
            for f in r['flights'][:2]:
                report.append(f"   {f.get('airline', 'Unknown')} - {f.get('stops', '?')} stops")

    # Deals under threshold
    if deals:
        report.append(f"\n--- DEALS UNDER ${CONFIG['price_threshold']}! ---")
        for d in deals:
            report.append(f"${d['price']} - {d['depart']} to {d['return']}")
    else:
        report.append(f"\nNo flights found under ${CONFIG['price_threshold']} threshold.")
        if sorted_results:
            cheapest = sorted_results[0]['price']
            report.append(f"Cheapest found: ${cheapest}")

    # Booking links
    report.append("\n--- BOOKING LINKS ---")
    if sorted_results:
        best = sorted_results[0]
        report.append(f"\nGoogle Flights:")
        report.append(f"https://www.google.com/travel/flights?q=Flights+from+BOS+to+CDG+on+{best['depart']}+returning+{best['return']}")
        report.append(f"\nKayak:")
        report.append(f"https://www.kayak.com/flights/BOS-CDG/{best['depart']}/{best['return']}/2adults")

    report.append("\n" + "="*60)

    return "\n".join(report)

def main():
    """Main entry point"""
    import argparse
    parser = argparse.ArgumentParser(description='Boston to Paris Flight Price Tracker')
    parser.add_argument('--origin', default='BOS', help='Origin airport code')
    parser.add_argument('--destination', default='CDG', help='Destination airport code')
    parser.add_argument('--start-date', default=CONFIG['date_range']['start'], help='Start date YYYY-MM-DD')
    parser.add_argument('--end-date', default=CONFIG['date_range']['end'], help='End date YYYY-MM-DD')
    parser.add_argument('--threshold', type=int, default=500, help='Price alert threshold')
    parser.add_argument('--quick', action='store_true', help='Quick scan (fewer dates)')
    args = parser.parse_args()

    # Update config with args
    CONFIG['origin'] = args.origin
    CONFIG['destination'] = args.destination
    CONFIG['date_range']['start'] = args.start_date
    CONFIG['date_range']['end'] = args.end_date
    CONFIG['price_threshold'] = args.threshold

    # Run search
    results, deals = search_flexible_dates()

    # Save results
    save_results(results, deals)

    # Generate report
    report = generate_report(results, deals)
    print(report)

    # Send notification if deals found
    if deals:
        msg = f"Flight deal! BOS->Paris from ${deals[0]['price']} on {deals[0]['depart']}"
        send_sms_notification(msg)

    return results, deals

if __name__ == "__main__":
    main()
