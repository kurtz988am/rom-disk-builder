; The sample's program: a tag, the data's length, the data (build/data.s, made by gen.py).
	dc.l	$53414d50
	dc.w	s_end-s_data
s_data:
	include	"build/data.s"
s_end:
	even
