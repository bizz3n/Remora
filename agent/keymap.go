package main

// keyDef maps a browser KeyboardEvent.code to native key codes.
type keyDef struct {
	code string
	vk   uint16 // Windows virtual-key code
	ext  bool   // Windows extended-key flag
	xks  uint32 // X11 keysym
	mac  uint16 // macOS virtual keycode (0xFFFF = none)
}

var keyByCode = map[string]keyDef{}

func addKey(code string, vk uint16, ext bool, xks uint32, mac uint16) {
	keyByCode[code] = keyDef{code, vk, ext, xks, mac}
}

func init() {
	macLetters := map[byte]uint16{'A': 0, 'S': 1, 'D': 2, 'F': 3, 'H': 4, 'G': 5, 'Z': 6, 'X': 7, 'C': 8, 'V': 9, 'B': 11,
		'Q': 12, 'W': 13, 'E': 14, 'R': 15, 'Y': 16, 'T': 17, 'O': 31, 'U': 32, 'I': 34, 'P': 35, 'L': 37, 'J': 38,
		'K': 40, 'N': 45, 'M': 46}
	for c := byte('A'); c <= 'Z'; c++ {
		addKey("Key"+string(c), uint16(c), false, uint32(c-'A'+'a'), macLetters[c])
	}
	macDigits := [10]uint16{29, 18, 19, 20, 21, 23, 22, 26, 28, 25}
	macNumpad := [10]uint16{82, 83, 84, 85, 86, 87, 88, 89, 91, 92}
	for d := 0; d <= 9; d++ {
		s := string(rune('0' + d))
		addKey("Digit"+s, uint16('0'+d), false, uint32('0'+d), macDigits[d])
		addKey("Numpad"+s, uint16(0x60+d), false, uint32(0xffb0+d), macNumpad[d])
	}
	macF := [12]uint16{122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111}
	for i := 0; i < 12; i++ {
		addKey("F"+itoa(i+1), uint16(0x70+i), false, uint32(0xffbe+i), macF[i])
	}
	for _, k := range []keyDef{
		{"Enter", 0x0D, false, 0xff0d, 36}, {"Escape", 0x1B, false, 0xff1b, 53}, {"Backspace", 0x08, false, 0xff08, 51},
		{"Tab", 0x09, false, 0xff09, 48}, {"Space", 0x20, false, 0x20, 49}, {"Minus", 0xBD, false, 0x2d, 27},
		{"Equal", 0xBB, false, 0x3d, 24}, {"BracketLeft", 0xDB, false, 0x5b, 33}, {"BracketRight", 0xDD, false, 0x5d, 30},
		{"Backslash", 0xDC, false, 0x5c, 42}, {"Semicolon", 0xBA, false, 0x3b, 41}, {"Quote", 0xDE, false, 0x27, 39},
		{"Backquote", 0xC0, false, 0x60, 50}, {"Comma", 0xBC, false, 0x2c, 43}, {"Period", 0xBE, false, 0x2e, 47},
		{"Slash", 0xBF, false, 0x2f, 44}, {"CapsLock", 0x14, false, 0xffe5, 57}, {"PrintScreen", 0x2C, true, 0xff61, 105},
		{"ScrollLock", 0x91, false, 0xff14, 107}, {"Pause", 0x13, false, 0xff13, 113}, {"Insert", 0x2D, true, 0xff63, 114},
		{"Home", 0x24, true, 0xff50, 115}, {"PageUp", 0x21, true, 0xff55, 116}, {"Delete", 0x2E, true, 0xffff, 117},
		{"End", 0x23, true, 0xff57, 119}, {"PageDown", 0x22, true, 0xff56, 121}, {"ArrowRight", 0x27, true, 0xff53, 124},
		{"ArrowLeft", 0x25, true, 0xff51, 123}, {"ArrowDown", 0x28, true, 0xff54, 125}, {"ArrowUp", 0x26, true, 0xff52, 126},
		{"NumLock", 0x90, true, 0xff7f, 71}, {"ShiftLeft", 0xA0, false, 0xffe1, 56}, {"ShiftRight", 0xA1, false, 0xffe2, 60},
		{"ControlLeft", 0xA2, false, 0xffe3, 59}, {"ControlRight", 0xA3, true, 0xffe4, 62}, {"AltLeft", 0xA4, false, 0xffe9, 58},
		{"AltRight", 0xA5, true, 0xffea, 61}, {"MetaLeft", 0x5B, true, 0xffeb, 55}, {"MetaRight", 0x5C, true, 0xffec, 54},
		{"ContextMenu", 0x5D, true, 0xff67, 110}, {"NumpadMultiply", 0x6A, false, 0xffaa, 67}, {"NumpadAdd", 0x6B, false, 0xffab, 69},
		{"NumpadSubtract", 0x6D, false, 0xffad, 78}, {"NumpadDecimal", 0x6E, false, 0xffae, 65},
		{"NumpadDivide", 0x6F, true, 0xffaf, 75}, {"NumpadEnter", 0x0D, true, 0xff8d, 76}, {"IntlBackslash", 0xE2, false, 0x3c, 10},
	} {
		addKey(k.code, k.vk, k.ext, k.xks, k.mac)
	}
}

func itoa(i int) string {
	if i >= 10 {
		return string(rune('0'+i/10)) + string(rune('0'+i%10))
	}
	return string(rune('0' + i))
}
