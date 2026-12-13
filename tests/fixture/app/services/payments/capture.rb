module Payments
  class Capture
    def self.call(payment)
      result = payment.capture!
      payment.order.pay! if result.success?
    end
  end
end
