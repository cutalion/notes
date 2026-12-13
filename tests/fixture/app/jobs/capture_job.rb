class CaptureJob
  def perform(payment)
    return if payment.captured?
    Payments::Capture.call(payment)
  end
end
