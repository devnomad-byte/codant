//! Pure selection geometry only: no window, capture, input, filesystem or subprocess.
#[path = "../src/windows/region_selection.rs"]
mod region_selection;

use region_selection::{KeyboardSelection, RegionRect, checked_region};

fn bounds(left: i32, top: i32, right: i32, bottom: i32) -> RegionRect {
    RegionRect {
        left,
        top,
        right,
        bottom,
    }
}

fn coordinates(rect: RegionRect) -> (i32, i32, i32, i32) {
    (rect.left, rect.top, rect.right, rect.bottom)
}

#[test]
fn checked_rectangle_keeps_physical_coordinates_at_positive_and_negative_origins() {
    let negative = checked_region(bounds(-2000, -500, 3000, 1200), -1950, -499, 500, 300)
        .expect("a rectangle within the negative-origin desktop must be accepted");
    assert_eq!(coordinates(negative), (-1950, -499, -1450, -199));

    let positive = checked_region(bounds(100, 200, 500, 600), 100, 200, 400, 400)
        .expect("the exclusive desktop edges must be reachable");
    assert_eq!(coordinates(positive), (100, 200, 500, 600));
}

#[test]
fn checked_rectangle_rejects_empty_outside_and_overflowing_geometry() {
    for (left, top, width, height) in [
        (-50, -20, 0, 1),
        (-50, -20, 1, 0),
        (-50, -20, -1, 1),
        (-51, -20, 1, 1),
        (-50, -21, 1, 1),
        (74, 0, 2, 1),
        (0, 59, 1, 2),
    ] {
        assert!(
            checked_region(bounds(-50, -20, 75, 60), left, top, width, height).is_none(),
            "invalid rectangle {left},{top},{width},{height} must not be selected"
        );
    }
    assert!(
        checked_region(
            bounds(i32::MAX - 100, 0, i32::MAX, 100),
            i32::MAX - 1,
            0,
            10,
            1
        )
        .is_none()
    );
    assert!(
        checked_region(
            bounds(0, i32::MAX - 100, 100, i32::MAX),
            0,
            i32::MAX - 1,
            1,
            10
        )
        .is_none()
    );
}

#[test]
fn keyboard_uses_bounded_pixels_and_ten_pixel_acceleration() {
    assert!(KeyboardSelection::new(0, 10).is_none());
    assert!(KeyboardSelection::new(10, 0).is_none());
    assert!(KeyboardSelection::new(-1, 10).is_none());
    let mut selection = KeyboardSelection::new(100, 80).expect("valid overlay");
    selection.move_cursor(i32::MIN, i32::MIN, false);
    let point = selection.cursor();
    assert_eq!((point.x, point.y), (0, 0));
    selection.move_cursor(1, 1, false);
    let point = selection.cursor();
    assert_eq!((point.x, point.y), (1, 1));
    selection.move_cursor(1, 1, true);
    let point = selection.cursor();
    assert_eq!((point.x, point.y), (11, 11));
    selection.move_cursor(i32::MAX, i32::MAX, true);
    let point = selection.cursor();
    assert_eq!((point.x, point.y), (100, 80));
}

#[test]
fn keyboard_requires_two_nonrepeated_enters_and_a_nonempty_rectangle() {
    let mut selection = KeyboardSelection::new(20, 20).expect("valid overlay");
    selection.move_cursor(i32::MIN, i32::MIN, false);
    assert!(selection.enter(true).is_none());
    selection.move_cursor(3, 4, false);
    assert!(selection.enter(false).is_none());
    selection.move_cursor(2, 0, false);
    assert!(
        selection.enter(false).is_none(),
        "zero height is not a selection"
    );
    selection.move_cursor(0, 1, false);
    assert!(
        selection.enter(true).is_none(),
        "a held Enter must not finish selection"
    );
    let rectangle = selection
        .enter(false)
        .expect("second deliberate Enter selects");
    assert_eq!(coordinates(rectangle), (3, 4, 5, 5));
}

#[test]
fn switching_to_mouse_or_losing_focus_forgets_the_keyboard_anchor() {
    let mut selection = KeyboardSelection::new(20, 20).expect("valid overlay");
    selection.move_cursor(i32::MIN, i32::MIN, false);
    assert!(selection.enter(false).is_none());
    selection.move_cursor(8, 8, false);
    selection.cancel_anchor();
    assert!(
        selection.enter(false).is_none(),
        "the old keyboard anchor must not finish"
    );
    selection.move_cursor(-3, -4, false);
    let rectangle = selection
        .enter(false)
        .expect("new anchor selects after mouse switch");
    assert_eq!(coordinates(rectangle), (5, 4, 8, 8));
}
